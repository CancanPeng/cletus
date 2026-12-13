import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { CliRenderer } from "@opentui/core";
import type { NoticeLevel } from "./types.js";

/**
 * Tokenize an editor command string (e.g. `$VISUAL` / `$EDITOR`) into an argv
 * array without invoking a shell.
 *
 * Handles:
 * - Single-quoted strings (literal content)
 * - Double-quoted strings (POSIX `\"`, `\\`, `\$`, `` \` ``, `\<newline>`
 *   escapes; Windows backslash-before-quote rules preserving path separators)
 * - Unquoted backslash escapes on POSIX (preserved literally on Windows)
 * - Adjacent quoted and unquoted segments (e.g. `--flag="a b"`)
 *
 * Throws on unterminated quotes or a trailing POSIX escape.
 */
export function parseEditorCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const isWin = platform === "win32";
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\") {
        if (isWin) {
          // Windows CommandLineToArgvW rule: backslashes only escape when
          // immediately followed by a double quote.
          let count = 1;
          while (i + count < command.length && command[i + count] === "\\") {
            count += 1;
          }
          if (command[i + count] === '"') {
            current += "\\".repeat(Math.floor(count / 2));
            if (count % 2 === 1) {
              current += '"';
              i += count;
            } else {
              i += count - 1;
            }
          } else {
            current += "\\".repeat(count);
            i += count - 1;
          }
          continue;
        }
        if (i + 1 < command.length) {
          const next = command[i + 1]!;
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            current += next;
            i += 1;
            continue;
          }
          if (next === "\n") {
            i += 1;
            continue;
          }
        }
      }
      current += ch;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (!isWin && ch === "\\") {
      if (i + 1 >= command.length) {
        throw new Error("Trailing escape in editor command");
      }
      const next = command[i + 1]!;
      i += 1;
      if (next === "\n") continue;
      current += next;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new Error("Unclosed quote in editor command");
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

export type EditorSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type SignalTarget = {
  on(event: "SIGINT", listener: () => void): unknown;
  off(event: "SIGINT", listener: () => void): unknown;
};

export type EditorHandoffHost = {
  getRenderer: () => Pick<CliRenderer, "suspend" | "resume"> | undefined;
  isStopped: () => boolean;
  notify: (text: string, level: NoticeLevel) => void;
  spawnFn?: EditorSpawnFn;
  signalTarget?: SignalTarget;
  platform?: NodeJS.Platform;
};

/**
 * Coordinates safe handoff of the terminal to an external editor:
 * - Tokenizes the editor command without invoking a shell (`shell: false`).
 * - Guards against re-entrancy and post-`stop()` invocation.
 * - Attaches a temporary no-op `SIGINT` handler while the editor owns the TTY.
 * - Guards `renderer.resume()` if `stop()` ran while suspended.
 * - Defers user notifications until after `renderer.resume()` completes.
 */
export class EditorHandoff {
  private readonly host: EditorHandoffHost;
  private active = false;

  constructor(host: EditorHandoffHost) {
    this.host = host;
  }

  isActive(): boolean {
    return this.active;
  }

  async editFile(filePath: string, editorCommand: string): Promise<void> {
    const renderer = this.host.getRenderer();
    if (!renderer || this.host.isStopped() || this.active) return;

    let tokens: string[];
    try {
      tokens = parseEditorCommand(editorCommand, this.host.platform);
    } catch (error) {
      this.host.notify(
        `Invalid editor command: ${error instanceof Error ? error.message : String(error)}`,
        "warn",
      );
      return;
    }

    const [cmd, ...args] = tokens;
    if (!cmd) {
      this.host.notify("Invalid editor command: command is empty", "warn");
      return;
    }

    this.active = true;
    let suspended = false;
    let sigintAttached = false;
    let notification: { text: string; level: NoticeLevel } | undefined;
    const signalTarget = this.host.signalTarget ?? process;
    const spawnFn = this.host.spawnFn ?? spawn;
    const ignoreSigint = (): void => {};

    try {
      await renderer.suspend();
      suspended = true;
      if (this.host.isStopped()) return;

      signalTarget.on("SIGINT", ignoreSigint);
      sigintAttached = true;

      const { code, signal } = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        const child = spawnFn(cmd, [...args, filePath], {
          stdio: "inherit",
          shell: false,
        });
        child.on("error", reject);
        child.on("close", (exitCode, exitSignal) => {
          resolve({ code: exitCode, signal: exitSignal });
        });
      });

      if (code !== 0) {
        const text =
          code !== null
            ? `Editor exited with code ${code}`
            : `Editor exited with signal ${signal ?? "unknown"}`;
        notification = { text, level: "warn" };
      }
    } catch (error) {
      notification = {
        text: `Editor failed: ${error instanceof Error ? error.message : String(error)}`,
        level: "warn",
      };
    } finally {
      if (sigintAttached) {
        signalTarget.off("SIGINT", ignoreSigint);
        sigintAttached = false;
      }
      try {
        if (suspended && !this.host.isStopped()) {
          await renderer.resume();
        }
      } finally {
        this.active = false;
      }
    }

    if (notification && !this.host.isStopped()) {
      this.host.notify(notification.text, notification.level);
    }
  }
}
