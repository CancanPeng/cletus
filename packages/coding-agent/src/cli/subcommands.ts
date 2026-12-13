import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  ConfigError,
  cletusHome,
  configPath,
  loadConfig,
  writeJsonAtomic,
  type SkillVisibility,
} from "../config.js";
import { importPi } from "../config/import-pi.js";
import { loadMcpConfig } from "../mcp/config.js";
import { ResourceLoader } from "../resources/index.js";
import { SessionManager } from "../session/manager.js";
import { asRecord } from "./helpers.js";
import { isProjectTrusted } from "./trust.js";

export async function mcpCommand(argv: string[]): Promise<number> {
  const action = argv[0];
  const rest = argv.slice(1);
  const cwd = process.cwd();
  const home = cletusHome();
  const localFlag = rest.includes("--local");
  const path = localFlag ? join(cwd, ".cletus", "mcp.json") : join(home, "mcp.json");
  if (action === "list") {
    const configs = await loadMcpConfig(cwd, home, true);
    for (const [name, config] of Object.entries(configs)) {
      process.stdout.write(`${name}\t${config.command ?? config.url ?? ""}\n`);
    }
    return 0;
  }
  if (action === "add") {
    const name = rest.find((value) => !value.startsWith("-"));
    if (!name) throw new ConfigError("Usage: cletus mcp add <name> [--local] -- <command...>");
    const terminator = rest.indexOf("--");
    const commandArgs = terminator >= 0 ? rest.slice(terminator + 1) : [];
    const urlIndex = rest.indexOf("--url");
    const url = urlIndex >= 0 ? rest[urlIndex + 1] : undefined;
    const headers: Record<string, string> = {};
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === "--header") {
        const pair = rest[index + 1] ?? "";
        const eq = pair.indexOf("=");
        if (eq > 0) headers[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
    }
    let config: Record<string, unknown> = {};
    try {
      config = asRecord(JSON.parse(await readFile(path, "utf8")));
    } catch {
      config = {};
    }
    const servers = asRecord(config["mcpServers"]);
    if (url) {
      servers[name] = { url, ...(Object.keys(headers).length ? { headers } : {}) };
    } else {
      if (commandArgs.length === 0) throw new ConfigError("mcp add requires a command after --");
      servers[name] = { command: commandArgs[0], args: commandArgs.slice(1) };
    }
    config["mcpServers"] = servers;
    await mkdir(dirname(path), { recursive: true });
    await writeJsonAtomic(path, config);
    return 0;
  }
  if (action === "remove") {
    const name = rest.find((value) => !value.startsWith("-"));
    if (!name) throw new ConfigError("Usage: cletus mcp remove <name> [--local]");
    let config: Record<string, unknown> = {};
    try {
      config = asRecord(JSON.parse(await readFile(path, "utf8")));
    } catch {
      return 0;
    }
    const servers = asRecord(config["mcpServers"]);
    delete servers[name];
    config["mcpServers"] = servers;
    await writeJsonAtomic(path, config);
    return 0;
  }
  throw new ConfigError("Usage: cletus mcp add|list|remove");
}

export async function sessionsCommand(argv: string[]): Promise<number> {
  if (argv[0] !== "list") throw new ConfigError("Usage: cletus sessions list");
  const infos = await SessionManager.list(process.cwd(), { home: cletusHome() });
  if (infos.length === 0) {
    process.stdout.write("No sessions\n");
    return 0;
  }
  for (const info of infos) {
    process.stdout.write(
      `${info.id}\t${info.timestamp}\t${info.messageCount}\t${info.firstUserText.replace(/\s+/g, " ").slice(0, 80)}\n`,
    );
  }
  return 0;
}

export async function skillsCommand(argv: string[]): Promise<number> {
  const action = argv[0] ?? "list";
  const name = argv[1];
  const home = cletusHome();
  const config = await loadConfig(home);
  const trusted = await isProjectTrusted(process.cwd(), home);
  const loader = new ResourceLoader(
    process.cwd(),
    home,
    config.skillOverrides,
    trusted,
  );
  const loaded = await loader.load();
  if (action === "list") {
    if (loaded.skills.length === 0) {
      process.stdout.write("No skills\n");
      return 0;
    }
    for (const skill of loaded.skills) {
      process.stdout.write(
        `${skill.visibility}\t${skill.source}\t${skill.name}\t${skill.path}\t${skill.description}\n`,
      );
    }
    return 0;
  }
  if (action === "set" || action === "enable" || action === "disable") {
    if (!name) throw new ConfigError(`Usage: cletus skills ${action} <name> [state]`);
    let state: SkillVisibility;
    if (action === "enable") state = "on";
    else if (action === "disable") state = "off";
    else {
      const raw = argv[2] ?? "";
      const mapped: Record<string, SkillVisibility> = {
        on: "on",
        "name-only": "name-only",
        "user-only": "user-invocable-only",
        "user-invocable-only": "user-invocable-only",
        off: "off",
      };
      const value = mapped[raw];
      if (!value) {
        throw new ConfigError(
          "Usage: cletus skills set <name> on|name-only|user-only|off",
        );
      }
      state = value;
    }
    if (!loaded.skills.some((skill) => skill.name === name)) {
      throw new ConfigError(`Skill not found: ${name}`);
    }
    config.skillOverrides[name] = state;
    await writeJsonAtomic(configPath(home), config);
    loader.setSkillOverrides(config.skillOverrides);
    const updated = (await loader.load()).skills.find((skill) => skill.name === name);
    if (!updated) throw new ConfigError(`Skill not found: ${name}`);
    process.stdout.write(`${name}\t${updated.visibility}\n`);
    return 0;
  }
  throw new ConfigError("Usage: cletus skills list|set|enable|disable");
}

export async function permissionsCommand(argv: string[]): Promise<number> {
  const home = cletusHome();
  const config = await loadConfig(home);
  const action = argv[0] ?? "list";
  const rule = argv.slice(1).join(" ").trim();
  const rules = config.permissions.allowWrite;
  if (action === "list") {
    if (rules.length === 0) process.stdout.write("No persistent write rules\n");
    else for (const item of rules) process.stdout.write(`${item}\n`);
    return 0;
  }
  if (action === "add") {
    if (!rule) throw new ConfigError("Usage: cletus permissions add <glob>");
    if (rules.includes(rule)) {
      process.stdout.write(`Already allowed: ${rule}\n`);
      return 0;
    }
    rules.push(rule);
  } else if (action === "remove") {
    if (!rule) throw new ConfigError("Usage: cletus permissions remove <glob>");
    const index = rules.indexOf(rule);
    if (index < 0) throw new ConfigError(`Rule not found: ${rule}`);
    rules.splice(index, 1);
  } else if (action === "reset") {
    rules.length = 0;
  } else {
    throw new ConfigError("Usage: cletus permissions list|add|remove|reset");
  }
  await writeJsonAtomic(configPath(home), config);
  process.stdout.write(
    `${action === "add" ? "Allowed" : action === "remove" ? "Removed" : "Reset"} ${rule || "write rules"}\n`,
  );
  return 0;
}

export async function importCommand(argv: string[]): Promise<number> {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      from: { type: "string" },
      force: { type: "boolean" },
    },
  });
  const report = await importPi({
    home: cletusHome(),
    ...(parsed.values.from ? { piHome: parsed.values.from } : {}),
    force: parsed.values.force === true,
  });
  process.stdout.write(
    `Imported ${report.providers} providers, ${report.models} models; default ${report.defaultModel ?? "(none)"}\n`,
  );
  return 0;
}

export async function runSubcommand(argv: string[]): Promise<number | undefined> {
  if (argv[0] === "mcp") return mcpCommand(argv.slice(1));
  if (argv[0] === "sessions") return sessionsCommand(argv.slice(1));
  if (argv[0] === "skills") return skillsCommand(argv.slice(1));
  if (argv[0] === "permissions") return permissionsCommand(argv.slice(1));
  if (argv[0] === "import-pi") return importCommand(argv.slice(1));
  return undefined;
}
