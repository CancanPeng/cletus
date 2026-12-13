import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { AgentTool, ToolResult } from "@cletus/agent";
import type { PermissionPolicy } from "../permissions/policy.js";
import { isStrictlyInside, realResolve } from "../permissions/sandbox.js";
import { truncateTail } from "./truncate.js";

const KILL_GRACE_MS = 500;

function sanitizeToolCallId(toolCallId: string): string {
  const cleaned = toolCallId
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 128);
  return cleaned || randomUUID();
}

function signalNumber(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const table = constants.signals as Record<string, number>;
  return 128 + (table[signal] ?? 1);
}

function trimLeadingSurrogate(value: string): string {
  if (value.length > 0) {
    const first = value.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) {
      return value.slice(1);
    }
  }
  return value;
}

export function createBashTool(deps: {
  policy: PermissionPolicy;
  cwd: string;
  home: string;
  model: string;
  sessionId: string;
}): AgentTool {
  return {
    name: "bash",
    snippet: "Execute bash commands",
    description: "Run a bash command and return combined stdout/stderr.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command to run" },
        timeout: { type: "number", description: "Timeout in milliseconds" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(params, ctx): Promise<ToolResult> {
      if (ctx.signal.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: "Command aborted" }],
        };
      }
      const command = String(params["command"] ?? "");
      const rawTimeout = Number(params["timeout"] ?? 120_000);
      const timeout = Number.isFinite(rawTimeout)
        ? Math.min(Math.max(rawTimeout, 1), 600_000)
        : 120_000;
      return await new Promise<ToolResult>((resolve) => {
        const child = spawn("/bin/bash", ["-lc", command], {
          cwd: deps.cwd,
          env: {
            ...process.env,
            CLETUS_SESSION_ID: deps.sessionId,
            CLETUS_MODEL: deps.model,
            CLETUS_CWD: deps.cwd,
          },
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        // Retain only the tail: truncateTail keeps the end, and unbounded
        // output from a chatty command must not grow without limit.
        const MAX_OUTPUT = 1_000_000;
        let output = "";
        let outputCapped = false;
        let finished = false;
        let lastUpdate = 0;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const clearKillTimer = (): void => {
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
        };
        child.once("exit", clearKillTimer);

        const pushUpdate = (): void => {
          if (finished) return;
          const now = Date.now();
          if (now - lastUpdate < 100) return;
          lastUpdate = now;
          const text = output.length > 20_000 ? truncateTail(output).text : output;
          ctx.onUpdate({
            content: [{ type: "text", text }],
            details: { streaming: true },
          });
        };
        const appendText = (text: string): void => {
          if (!text) return;
          output += text;
          if (output.length > MAX_OUTPUT) {
            output = trimLeadingSurrogate(output.slice(-MAX_OUTPUT));
            outputCapped = true;
          }
        };
        child.stdout.on("data", (chunk: Buffer) => {
          appendText(stdoutDecoder.write(chunk));
          pushUpdate();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          appendText(stderrDecoder.write(chunk));
          pushUpdate();
        });

        const kill = (): void => {
          if (!child.pid) return;
          const pid = child.pid;
          try {
            process.kill(-pid, "SIGTERM");
          } catch {
            return; // already exited
          }
          clearKillTimer();
          killTimer = setTimeout(() => {
            killTimer = undefined;
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              // already exited
            }
          }, KILL_GRACE_MS);
          killTimer.unref();
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          if (finished) return;
          finished = true;
          cleanup();
          kill();
          appendText(stdoutDecoder.end());
          appendText(stderrDecoder.end());
          const tail = output ? `\n${truncateTail(output).text}` : "";
          resolve({
            isError: true,
            content: [{ type: "text", text: `Command aborted${tail}` }],
          });
        };
        const timer = setTimeout(() => {
          if (finished) return;
          finished = true;
          cleanup();
          kill();
          appendText(stdoutDecoder.end());
          appendText(stderrDecoder.end());
          const tail = output ? `\n${truncateTail(output).text}` : "";
          resolve({
            isError: true,
            content: [
              {
                type: "text",
                text: `Command timed out after ${Math.round(timeout / 1000)}s${tail}`,
              },
            ],
          });
        }, timeout);
        ctx.signal.addEventListener("abort", onAbort, { once: true });

        child.on("error", (error) => {
          clearKillTimer();
          if (finished) return;
          finished = true;
          cleanup();
          resolve({
            isError: true,
            content: [{ type: "text", text: `Failed to run command: ${error.message}` }],
          });
        });
        child.on("close", (code, signal) => {
          clearKillTimer();
          if (finished) return;
          finished = true;
          cleanup();
          appendText(stdoutDecoder.end());
          appendText(stderrDecoder.end());
          const exitCode = code ?? signalNumber(signal);
          const truncated = truncateTail(output);
          void (async () => {
            let text = truncated.text;
            if (truncated.truncated) {
              const tmpDir = resolvePath(deps.home, "tmp");
              try {
                await mkdir(tmpDir, { recursive: true });
                const realTmpDir = await realResolve(tmpDir);
                const safeId = sanitizeToolCallId(String(ctx.toolCallId ?? ""));
                const candidatePath = resolvePath(realTmpDir, `bash-${safeId}.log`);
                const realLogPath = await realResolve(candidatePath);
                if (!isStrictlyInside(realTmpDir, realLogPath)) {
                  throw new Error(`Log path outside tmp directory: ${realLogPath}`);
                }
                await writeFile(realLogPath, output, "utf8");
                text += `\nFull output: ${realLogPath}`;
              } catch {
                // Best effort: the truncated output is still returned.
              }
            }
            if (outputCapped) text += "\n[output capped at 1MB; earliest output dropped]";
            text += `\nExit code: ${exitCode}`;
            resolve({
              isError: exitCode !== 0,
              content: [{ type: "text", text }],
            });
          })();
        });
      });
    },
  };
}
