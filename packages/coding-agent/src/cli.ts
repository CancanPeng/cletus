#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --experimental-ffi
import { resolve } from "node:path";
import {
  ConfigError,
  authPath,
  cletusHome,
  loadAuth,
  loadConfig,
  resolveModel,
} from "./config.js";
import { importPi } from "./config/import-pi.js";
import { ExtensionHost } from "./extensions/host.js";
import { McpManager } from "./mcp/manager.js";
import { ResourceLoader } from "./resources/index.js";
import { SessionManager } from "./session/manager.js";
import {
  BUILTIN_COMMANDS,
  BUILTIN_TOOLS,
  VERSION,
  helpText,
  parseCliArgs,
} from "./cli/args.js";
import { askYesNo } from "./cli/helpers.js";
import { runPrint } from "./cli/print.js";
import { runSubcommand } from "./cli/subcommands.js";
import { decideTrust } from "./cli/trust.js";
import { runTui } from "./cli/tui-runner.js";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const subcommandResult = await runSubcommand(argv);
  if (subcommandResult !== undefined) return subcommandResult;

  const parsed = parseCliArgs(argv);
  if (parsed.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (parsed.help) {
    process.stdout.write(`${helpText()}\n`);
    return 0;
  }

  const cwd = resolve(parsed.cwd ?? process.cwd());
  const home = cletusHome();
  let config = await loadConfig(home);
  let auth = await loadAuth(authPath(home));
  const interactive =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) && !parsed.print && !parsed.json;
  const prompt = parsed.prompt;

  if (config.models.length === 0) {
    if (interactive) {
      if (await askYesNo("Import pi models from ~/.pi?")) {
        // loadConfig auto-created an empty default config; importing over it
        // is the intended first-run flow.
        await importPi({ home, force: true });
        config = await loadConfig(home);
        auth = await loadAuth(authPath(home));
      }
    }
    if (config.models.length === 0) {
      process.stderr.write("No models configured. Run: cletus import-pi\n");
      return 2;
    }
  }

  if (parsed.maxTurns !== undefined) {
    const turns = Number(parsed.maxTurns);
    if (!Number.isFinite(turns) || turns < 1) {
      throw new ConfigError("--max-turns must be a positive number");
    }
    config.maxTurns = Math.floor(turns);
  }

  const model = resolveModel(config, auth, parsed.model);
  const trustProject = await decideTrust(cwd, home, interactive, parsed.trust);
  const resources = new ResourceLoader(cwd, home, config.skillOverrides, trustProject);
  await resources.load();

  const extensions = new ExtensionHost({
    cwd,
    home,
    trustProject,
    builtinToolNames: BUILTIN_TOOLS,
    builtinCommands: BUILTIN_COMMANDS,
    notify: (text) => process.stderr.write(`${text}\n`),
  });
  if (!parsed.noExtensions) await extensions.load();
  const mcp = await McpManager.create(cwd, home, { trustProject });

  let manager: SessionManager;
  if (parsed.resume) {
    const found = await SessionManager.find(cwd, parsed.resume, { home });
    if (!found) throw new ConfigError(`Session not found: ${parsed.resume}`);
    manager = found;
  } else if (parsed.continue) {
    const infos = await SessionManager.list(cwd, { home });
    const latest = infos[0];
    if (!latest) throw new ConfigError("No sessions to continue");
    manager = await SessionManager.open(latest.filePath);
  } else {
    manager = await SessionManager.create(cwd, { home });
  }

  try {
    if (parsed.json || parsed.print || (!process.stdout.isTTY && prompt)) {
      if (!prompt) throw new ConfigError("No prompt and stdin is not a TTY");
      await mcp.start();
      return await runPrint({
        cwd,
        home,
        config,
        auth,
        model,
        manager,
        resources,
        mcp,
        extensions,
        prompt,
        json: parsed.json,
        yolo: parsed.yolo,
      });
    }
    if (!interactive) throw new ConfigError("No prompt and stdin is not a TTY");
    return await runTui({
      cwd,
      home,
      config,
      auth,
      model,
      manager,
      resources,
      mcp,
      extensions,
      yolo: parsed.yolo,
    });
  } finally {
    await mcp.dispose();
    await extensions.dispose();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = error instanceof ConfigError ? 2 : 1;
  });
