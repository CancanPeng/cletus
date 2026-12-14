#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --experimental-ffi
import { resolve } from "node:path";
import {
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
import {
  BUILTIN_COMMANDS,
  BUILTIN_TOOLS,
  VERSION,
  exitCodeForError,
  helpText,
  parseCliArgs,
  parseMaxTurns,
  validateExecutionMode,
} from "./cli/args.js";
import { askYesNo, resolveInitialSession } from "./cli/helpers.js";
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

  // Validate CLI overrides and prompt/TTY preconditions BEFORE creating any
  // session file or loading project resources.
  const maxTurnsOverride = parseMaxTurns(parsed.maxTurns);
  const mode = validateExecutionMode({
    print: parsed.print,
    json: parsed.json,
    prompt: parsed.prompt,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  });
  const interactive = mode === "tui";
  const prompt = parsed.prompt;

  const cwd = resolve(parsed.cwd ?? process.cwd());
  const home = cletusHome();
  let config = await loadConfig(home);
  let auth = await loadAuth(authPath(home));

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

  try {
    const manager = await resolveInitialSession({
      cwd,
      home,
      resume: parsed.resume,
      continue: parsed.continue,
    });

    if (mode === "print") {
      return await runPrint({
        cwd,
        home,
        config,
        ...(maxTurnsOverride !== undefined ? { maxTurnsOverride } : {}),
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
    return await runTui({
      cwd,
      home,
      config,
      ...(maxTurnsOverride !== undefined ? { maxTurnsOverride } : {}),
      auth,
      model,
      manager,
      resources,
      mcp,
      extensions,
      yolo: parsed.yolo,
      ...(prompt ? { initialPrompt: prompt } : {}),
    });
  } finally {
    await Promise.allSettled([mcp.dispose(), extensions.dispose()]);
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
    process.exitCode = exitCodeForError(error);
  });
