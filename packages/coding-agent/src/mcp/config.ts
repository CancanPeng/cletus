import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  enabled?: boolean;
};

export type McpConfig = { mcpServers: Record<string, McpServerConfig> };

const FORBIDDEN_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function substitute(value: string): string {
  if (typeof value !== "string") return "";
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const result = process.env[name];
    if (result === undefined) {
      process.stderr.write(`Warning: MCP env var ${name} is not set\n`);
      return "";
    }
    return result;
  });
}

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_NAMES.has(key)) continue;
    if (typeof value === "string") out[key] = substitute(value);
  }
  return out;
}

function normalize(raw: Record<string, unknown>): McpServerConfig {
  const config: McpServerConfig = {};
  if (typeof raw["command"] === "string") config.command = substitute(raw["command"]);
  if (Array.isArray(raw["args"])) {
    config.args = raw["args"]
      .filter((item): item is string => typeof item === "string")
      .map(substitute);
  }
  if (typeof raw["cwd"] === "string") config.cwd = substitute(raw["cwd"]);
  if (typeof raw["url"] === "string") config.url = substitute(raw["url"]);
  const env = normalizeStringRecord(raw["env"]);
  if (env !== undefined) config.env = env;
  const headers = normalizeStringRecord(raw["headers"]);
  if (headers !== undefined) config.headers = headers;
  if (typeof raw["timeout"] === "number" && Number.isFinite(raw["timeout"])) {
    config.timeout = raw["timeout"];
  }
  if (typeof raw["enabled"] === "boolean") config.enabled = raw["enabled"];
  return config;
}

async function readConfig(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isPlainObject(parsed)) return {};
    const servers = parsed["mcpServers"];
    if (!isPlainObject(servers)) return {};
    return servers;
  } catch {
    return {};
  }
}

export async function loadMcpConfig(
  cwd: string,
  home: string,
  trustProject: boolean,
): Promise<Record<string, McpServerConfig>> {
  const user = await readConfig(join(home, "mcp.json"));
  const project = trustProject ? await readConfig(join(cwd, ".cletus", "mcp.json")) : {};
  const merged = new Map<string, Record<string, unknown>>();
  for (const [name, entry] of Object.entries(user)) {
    if (FORBIDDEN_NAMES.has(name) || !/^[A-Za-z0-9_-]+$/.test(name)) {
      process.stderr.write(`Warning: invalid MCP server name: ${name}\n`);
      continue;
    }
    if (!isPlainObject(entry)) {
      process.stderr.write(`Warning: invalid MCP server config for ${name}\n`);
      continue;
    }
    merged.set(name, entry);
  }
  for (const [name, entry] of Object.entries(project)) {
    if (FORBIDDEN_NAMES.has(name) || !/^[A-Za-z0-9_-]+$/.test(name)) {
      process.stderr.write(`Warning: invalid MCP server name: ${name}\n`);
      continue;
    }
    if (!isPlainObject(entry)) {
      process.stderr.write(`Warning: invalid MCP server config for ${name}\n`);
      merged.delete(name);
      continue;
    }
    // Replace the entire entry rather than shallow-merging so personal
    // credentials (env/headers) never leak into project overrides.
    merged.set(name, entry);
  }
  const valid: Record<string, McpServerConfig> = {};
  for (const [name, raw] of merged) {
    const config = normalize(raw);
    if (config.enabled === false) continue;
    if (!config.command && !config.url) {
      process.stderr.write(`Warning: MCP server ${name} has neither command nor url\n`);
      continue;
    }
    valid[name] = config;
  }
  return valid;
}
