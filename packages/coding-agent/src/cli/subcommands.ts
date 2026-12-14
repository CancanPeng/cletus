import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  ConfigError,
  cletusHome,
  loadConfig,
  writeJsonAtomic,
  type SkillVisibility,
} from "../config.js";
import { importPi } from "../config/import-pi.js";
import { loadMcpConfig } from "../mcp/config.js";
import { ResourceLoader } from "../resources/index.js";
import { SessionManager } from "../session/manager.js";
import { isParseArgsError } from "./args.js";
import { asRecord, patchConfigFile } from "./helpers.js";
import { isProjectTrusted } from "./trust.js";

const FORBIDDEN_SERVER_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export type SubcommandIO = {
  cwd?: string;
  home?: string;
  stdout?: (text: string) => void;
};

export type ParsedMcpAddArgs = {
  name: string;
  local: boolean;
  url?: string;
  headers: Record<string, string>;
  commandArgs: string[];
};

/**
 * Parse `cletus mcp add ...` arguments strictly splitting at `--` so flags
 * belonging to the server command are never misread as cletus flags, and
 * `<name>` is never confused with a flag value or the command executable.
 */
export function parseMcpAddArgs(rest: string[]): ParsedMcpAddArgs {
  const terminator = rest.indexOf("--");
  const flagArgs = terminator >= 0 ? rest.slice(0, terminator) : rest;
  const commandArgs = terminator >= 0 ? rest.slice(terminator + 1) : [];

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: flagArgs,
      allowPositionals: true,
      options: {
        local: { type: "boolean" },
        url: { type: "string" },
        header: { type: "string", multiple: true },
      },
    });
  } catch (error) {
    if (isParseArgsError(error)) {
      throw new ConfigError(error.message);
    }
    throw error;
  }

  if (parsed.positionals.length !== 1) {
    throw new ConfigError(
      "Usage: cletus mcp add <name> [--local] (--url <url> [--header Key=Value]... | -- <command...>)",
    );
  }
  const name = parsed.positionals[0]!;
  if (!name || FORBIDDEN_SERVER_NAMES.has(name)) {
    throw new ConfigError(`Invalid MCP server name: ${name}`);
  }

  const url = typeof parsed.values.url === "string" ? parsed.values.url : undefined;
  if (url !== undefined && !url.trim()) {
    throw new ConfigError("mcp add --url requires a non-empty URL");
  }
  if (url !== undefined && commandArgs.length > 0) {
    throw new ConfigError("mcp add accepts either --url or a command after --, not both");
  }
  if (url === undefined && commandArgs.length === 0) {
    throw new ConfigError("mcp add requires a command after -- (or --url <url>)");
  }

  const headers: Record<string, string> = {};
  const rawHeaders = Array.isArray(parsed.values.header) ? parsed.values.header : [];
  for (const raw of rawHeaders) {
    if (typeof raw !== "string") continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      throw new ConfigError(`Invalid --header value "${raw}": expected Key=Value`);
    }
    headers[raw.slice(0, eq)] = raw.slice(eq + 1);
  }

  return {
    name,
    local: parsed.values.local === true,
    ...(url !== undefined ? { url } : {}),
    headers,
    commandArgs,
  };
}

export function parseMcpRemoveArgs(rest: string[]): { name: string; local: boolean } {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        local: { type: "boolean" },
      },
    });
  } catch (error) {
    if (isParseArgsError(error)) {
      throw new ConfigError(error.message);
    }
    throw error;
  }
  if (parsed.positionals.length !== 1) {
    throw new ConfigError("Usage: cletus mcp remove <name> [--local]");
  }
  const name = parsed.positionals[0]!;
  if (!name || FORBIDDEN_SERVER_NAMES.has(name)) {
    throw new ConfigError(`Invalid MCP server name: ${name}`);
  }
  return { name, local: parsed.values.local === true };
}

export async function mcpCommand(argv: string[], io?: SubcommandIO): Promise<number> {
  const action = argv[0];
  const rest = argv.slice(1);
  const cwd = io?.cwd ?? process.cwd();
  const home = io?.home ?? cletusHome();
  const write = io?.stdout ?? ((text: string) => process.stdout.write(text));

  if (action === "list") {
    const trusted = await isProjectTrusted(cwd, home);
    const configs = await loadMcpConfig(cwd, home, trusted);
    for (const [name, config] of Object.entries(configs)) {
      write(`${name}\t${config.command ?? config.url ?? ""}\n`);
    }
    return 0;
  }
  if (action === "add") {
    const parsed = parseMcpAddArgs(rest);
    const path = parsed.local ? join(cwd, ".cletus", "mcp.json") : join(home, "mcp.json");
    let config: Record<string, unknown> = {};
    try {
      config = asRecord(JSON.parse(await readFile(path, "utf8")));
    } catch {
      config = {};
    }
    const servers = asRecord(config["mcpServers"]);
    if (parsed.url !== undefined) {
      servers[parsed.name] = {
        url: parsed.url,
        ...(Object.keys(parsed.headers).length ? { headers: parsed.headers } : {}),
      };
    } else {
      servers[parsed.name] = {
        command: parsed.commandArgs[0],
        args: parsed.commandArgs.slice(1),
      };
    }
    config["mcpServers"] = servers;
    await mkdir(dirname(path), { recursive: true });
    await writeJsonAtomic(path, config);
    return 0;
  }
  if (action === "remove") {
    const parsed = parseMcpRemoveArgs(rest);
    const path = parsed.local ? join(cwd, ".cletus", "mcp.json") : join(home, "mcp.json");
    let config: Record<string, unknown> = {};
    try {
      config = asRecord(JSON.parse(await readFile(path, "utf8")));
    } catch {
      return 0;
    }
    const servers = asRecord(config["mcpServers"]);
    delete servers[parsed.name];
    config["mcpServers"] = servers;
    await writeJsonAtomic(path, config);
    return 0;
  }
  throw new ConfigError("Usage: cletus mcp add|list|remove");
}

export async function sessionsCommand(argv: string[], io?: SubcommandIO): Promise<number> {
  if (argv[0] !== "list") throw new ConfigError("Usage: cletus sessions list");
  const cwd = io?.cwd ?? process.cwd();
  const home = io?.home ?? cletusHome();
  const write = io?.stdout ?? ((text: string) => process.stdout.write(text));
  const infos = await SessionManager.list(cwd, { home });
  if (infos.length === 0) {
    write("No sessions\n");
    return 0;
  }
  for (const info of infos) {
    write(
      `${info.id}\t${info.timestamp}\t${info.messageCount}\t${info.firstUserText.replace(/\s+/g, " ").slice(0, 80)}\n`,
    );
  }
  return 0;
}

export async function skillsCommand(argv: string[], io?: SubcommandIO): Promise<number> {
  const action = argv[0] ?? "list";
  const name = argv[1];
  const cwd = io?.cwd ?? process.cwd();
  const home = io?.home ?? cletusHome();
  const write = io?.stdout ?? ((text: string) => process.stdout.write(text));
  const config = await loadConfig(home);
  const trusted = await isProjectTrusted(cwd, home);
  const loader = new ResourceLoader(cwd, home, config.skillOverrides, trusted);
  const loaded = await loader.load();
  if (action === "list") {
    if (loaded.skills.length === 0) {
      write("No skills\n");
      return 0;
    }
    for (const skill of loaded.skills) {
      write(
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
    const updatedConfig = await patchConfigFile(home, (disk) => {
      disk.skillOverrides[name] = state;
    });
    loader.setSkillOverrides(updatedConfig.skillOverrides);
    const updated = (await loader.load()).skills.find((skill) => skill.name === name);
    if (!updated) throw new ConfigError(`Skill not found: ${name}`);
    write(`${name}\t${updated.visibility}\n`);
    return 0;
  }
  throw new ConfigError("Usage: cletus skills list|set|enable|disable");
}

export async function permissionsCommand(argv: string[], io?: SubcommandIO): Promise<number> {
  const home = io?.home ?? cletusHome();
  const write = io?.stdout ?? ((text: string) => process.stdout.write(text));
  const config = await loadConfig(home);
  const action = argv[0] ?? "list";
  const rule = argv.slice(1).join(" ").trim();
  const rules = config.permissions.allowWrite;
  if (action === "list") {
    if (rules.length === 0) write("No persistent write rules\n");
    else for (const item of rules) write(`${item}\n`);
    return 0;
  }
  if (action === "add") {
    if (!rule) throw new ConfigError("Usage: cletus permissions add <glob>");
    if (rules.includes(rule)) {
      write(`Already allowed: ${rule}\n`);
      return 0;
    }
    await patchConfigFile(home, (disk) => {
      if (!disk.permissions.allowWrite.includes(rule)) {
        disk.permissions.allowWrite.push(rule);
      }
    });
  } else if (action === "remove") {
    if (!rule) throw new ConfigError("Usage: cletus permissions remove <glob>");
    if (!rules.includes(rule)) throw new ConfigError(`Rule not found: ${rule}`);
    await patchConfigFile(home, (disk) => {
      const index = disk.permissions.allowWrite.indexOf(rule);
      if (index >= 0) disk.permissions.allowWrite.splice(index, 1);
    });
  } else if (action === "reset") {
    await patchConfigFile(home, (disk) => {
      disk.permissions.allowWrite = [];
    });
  } else {
    throw new ConfigError("Usage: cletus permissions list|add|remove|reset");
  }
  write(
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
