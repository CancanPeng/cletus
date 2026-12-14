import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import type { AgentMessage } from "@cletus/agent";
import type { Model } from "@cletus/ai";
import {
  ConfigError,
  configPath,
  loadConfig,
  writeJsonAtomic,
  type AuthStore,
  type CletusConfig,
} from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { McpManager } from "../mcp/manager.js";
import type { PermissionPolicy } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import { SessionManager } from "../session/manager.js";
import { AgentSession, type CompactionProgress } from "../session/session.js";
import { shortTokens } from "../session/usage.js";

const execFileAsync = promisify(execFile);

export type CliSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

export type SignalTarget = {
  on(signal: CliSignal, listener: () => void): unknown;
  off(signal: CliSignal, listener: () => void): unknown;
};

/** Conventional POSIX exit codes for termination signals (128 + signal number). */
export function signalExitCode(signal: CliSignal): number {
  switch (signal) {
    case "SIGHUP":
      return 129;
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value)) result[key] = entry;
  }
  return result;
}

export type AskYesNoIO = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  isTTY?: boolean;
};

export async function askYesNo(question: string, io?: AskYesNoIO): Promise<boolean> {
  const input = io?.input ?? process.stdin;
  const output = io?.output ?? process.stderr;
  const isTTY = io?.isTTY ?? Boolean((input as { isTTY?: boolean }).isTTY);
  if (!isTTY) return false;
  const rl = createInterface({ input, output });
  const ac = new AbortController();
  const onClose = (): void => ac.abort();
  rl.once("close", onClose);
  try {
    const answer = await rl.question(`${question} [y/N] `, { signal: ac.signal });
    return /^y(es)?$/i.test(answer.trim());
  } catch {
    // EOF (Ctrl+D) or closed input stream aborts/rejects rl.question(); treat as "no".
    return false;
  } finally {
    rl.off("close", onClose);
    rl.close();
  }
}

const configWriteQueues = new Map<string, Promise<void>>();

/**
 * Apply a single-field patch on top of a freshly read on-disk config.json.
 * Serialized per path so rapid in-process updates don't clobber each other,
 * and external concurrent edits (or transient CLI overrides like --max-turns)
 * are preserved / never persisted.
 */
export async function patchConfigFile(
  home: string,
  mutate: (disk: CletusConfig) => void,
): Promise<CletusConfig> {
  const target = configPath(home);
  const previous = configWriteQueues.get(target) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  configWriteQueues.set(target, chained);

  await previous;
  try {
    const disk = await loadConfig(home, target);
    mutate(disk);
    await writeJsonAtomic(target, disk);
    return disk;
  } finally {
    release();
    if (configWriteQueues.get(target) === chained) {
      configWriteQueues.delete(target);
    }
  }
}

export type ResolveInitialSessionOptions = {
  cwd: string;
  home: string;
  resume?: string | undefined;
  continue?: boolean | undefined;
};

export async function resolveInitialSession(
  opts: ResolveInitialSessionOptions,
): Promise<SessionManager> {
  if (opts.resume) {
    const found = await SessionManager.find(opts.cwd, opts.resume, { home: opts.home });
    if (!found) throw new ConfigError(`Session not found: ${opts.resume}`);
    return found;
  }
  if (opts.continue) {
    const infos = await SessionManager.list(opts.cwd, { home: opts.home, limit: 1 });
    const latest = infos[0];
    if (!latest) throw new ConfigError("No sessions to continue");
    return SessionManager.open(latest.filePath);
  }
  return SessionManager.create(opts.cwd, { home: opts.home });
}

export async function gitBranch(cwd: string): Promise<string | undefined> {
  try {
    const branch = await execFileAsync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 1000,
    });
    const name = String(branch.stdout).trim();
    if (name && name !== "HEAD") return name;
    const sha = await execFileAsync("git", ["-C", cwd, "rev-parse", "--short", "HEAD"], {
      timeout: 1000,
    });
    return String(sha.stdout).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

export function contextLabel(session: AgentSession): string {
  const usage = session.getContextUsage();
  const percent = usage.window > 0 ? Math.round((usage.used / usage.window) * 100) : 0;
  return `${shortTokens(usage.used)}/${shortTokens(usage.window)} ${Math.min(100, percent)}%`;
}

export function eventText(message: AgentMessage): string {
  if (message.role === "assistant") {
    return message.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
  }
  return "";
}

export function eventThinking(message: AgentMessage): string {
  if (message.role === "assistant") {
    return message.content
      .map((block) => (block.type === "thinking" ? block.thinking : ""))
      .join("");
  }
  return "";
}

export type CreateSessionOptions = {
  cwd: string;
  home: string;
  config: CletusConfig;
  maxTurnsOverride?: number | undefined;
  auth: AuthStore;
  model: Model;
  manager: SessionManager;
  resources: ResourceLoader;
  policy: PermissionPolicy;
  mcp: McpManager;
  extensions: ExtensionHost;
  onNotice: (text: string, level?: "info" | "warn" | "error") => void;
  onCompaction?: (event: CompactionProgress) => void;
};

export async function createSessionFor(opts: CreateSessionOptions): Promise<AgentSession> {
  const sessionConfig: CletusConfig =
    opts.maxTurnsOverride !== undefined
      ? { ...opts.config, maxTurns: opts.maxTurnsOverride }
      : opts.config;
  return AgentSession.create({
    cwd: opts.cwd,
    home: opts.home,
    config: sessionConfig,
    auth: opts.auth,
    model: opts.model,
    sessionManager: opts.manager,
    resources: opts.resources,
    permissions: opts.policy,
    mcp: opts.mcp,
    extensions: opts.extensions,
    onNotice: opts.onNotice,
    ...(opts.onCompaction ? { onCompaction: opts.onCompaction } : {}),
  });
}
