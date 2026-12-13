import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import type { AgentMessage } from "@cletus/agent";
import type { Model } from "@cletus/ai";
import type { AuthStore, CletusConfig } from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { McpManager } from "../mcp/manager.js";
import type { PermissionPolicy } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import type { SessionManager } from "../session/manager.js";
import { AgentSession, type CompactionProgress } from "../session/session.js";
import { shortTokens } from "../session/usage.js";

const execFileAsync = promisify(execFile);

export function asRecord(value: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value)) result[key] = entry;
  }
  return result;
}

export async function askYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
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
  return AgentSession.create({
    cwd: opts.cwd,
    home: opts.home,
    config: opts.config,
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
