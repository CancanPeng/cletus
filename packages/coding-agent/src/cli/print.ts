import type { AgentEvent } from "@cletus/agent";
import { toolContentText, type Model } from "@cletus/ai";
import type { AuthStore, CletusConfig } from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { McpManager } from "../mcp/manager.js";
import { PermissionPolicy } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import type { SessionManager } from "../session/manager.js";
import type { AgentSession } from "../session/session.js";
import {
  createSessionFor,
  signalExitCode,
  type CliSignal,
  type CreateSessionOptions,
  type SignalTarget,
} from "./helpers.js";

/**
 * Non-zero exit code when non-interactive print mode halts because the
 * configured turn limit (`maxTurns` × `maxAutoContinues + 1`) was reached.
 * Distinct from 1 (runtime/model error), 2 (CLI/config error), and 128+N (signals).
 */
export const EXIT_CODE_TURN_LIMIT = 3;

export type PrintOptions = {
  cwd: string;
  home: string;
  config: CletusConfig;
  maxTurnsOverride?: number | undefined;
  auth: AuthStore;
  model: Model;
  manager: SessionManager;
  resources: ResourceLoader;
  mcp: McpManager;
  extensions: ExtensionHost;
  prompt: string;
  json: boolean;
  yolo: boolean;
  /** Optional test seams; omitted in production CLI runs. */
  signalTarget?: SignalTarget;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  forceExit?: (code: number) => void;
  createSession?: (opts: CreateSessionOptions) => Promise<AgentSession>;
};

/**
 * Safely serialize an event or result payload as a single JSON line:
 * - Tracks an ancestor stack so shared non-circular references serialize intact,
 *   while true cycles are replaced with `"[circular]"`.
 * - Converts `BigInt` values to strings instead of failing the whole event.
 * - Replaces functions with `"[unserializable]"`.
 */
export function serializeEvent(event: AgentEvent | Record<string, unknown>): string {
  const ancestors: object[] = [];
  try {
    return JSON.stringify(event, function (this: unknown, _key: string, value: unknown) {
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "function") return "[unserializable]";
      if (value && typeof value === "object") {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
          ancestors.pop();
        }
        if (ancestors.includes(value)) return "[circular]";
        ancestors.push(value);
      }
      return value;
    });
  } catch {
    return JSON.stringify({ type: "error", message: "Failed to serialize event" });
  }
}

export async function runPrint(opts: PrintOptions): Promise<number> {
  const signalTarget = opts.signalTarget ?? process;
  const writeOut = opts.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = opts.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const forceExit = opts.forceExit ?? ((code: number) => process.exit(code));
  const makeSession = opts.createSession ?? createSessionFor;

  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let receivedSignal: CliSignal | undefined;
  let startingMcp = false;

  // Register signal cleanup BEFORE awaiting mcp.start() so termination signals
  // arriving during MCP startup abort cleanly and exit with 129/130/143.
  const makeSignalHandler = (signal: CliSignal): (() => void) => () => {
    if (receivedSignal !== undefined) {
      forceExit(signalExitCode(signal));
      return;
    }
    receivedSignal = signal;
    session?.abort();
    if (startingMcp) {
      void opts.mcp.dispose();
    }
  };
  const onSigint = makeSignalHandler("SIGINT");
  const onSigterm = makeSignalHandler("SIGTERM");
  const onSighup = makeSignalHandler("SIGHUP");

  signalTarget.on("SIGINT", onSigint);
  signalTarget.on("SIGTERM", onSigterm);
  signalTarget.on("SIGHUP", onSighup);

  try {
    startingMcp = true;
    try {
      await opts.mcp.start();
    } finally {
      startingMcp = false;
    }
    if (receivedSignal !== undefined) {
      return signalExitCode(receivedSignal);
    }

    const policy = new PermissionPolicy({
      cwd: opts.cwd,
      readOnlyRoots: opts.resources.cached?.readOnlyRoots ?? [],
      allowWrite: opts.config.permissions.allowWrite,
      yolo: opts.yolo,
      interactive: false,
    });

    session = await makeSession({
      cwd: opts.cwd,
      home: opts.home,
      config: opts.config,
      ...(opts.maxTurnsOverride !== undefined
        ? { maxTurnsOverride: opts.maxTurnsOverride }
        : {}),
      auth: opts.auth,
      model: opts.model,
      manager: opts.manager,
      resources: opts.resources,
      policy,
      mcp: opts.mcp,
      extensions: opts.extensions,
      onNotice: (text) => writeErr(`${text}\n`),
    });

    if (receivedSignal !== undefined) {
      return signalExitCode(receivedSignal);
    }

    let printed = "";
    let stopReason = "stop";
    unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_start") {
        printed = "";
      } else if (event.type === "message_start" && event.message.role === "assistant") {
        // Track streamed text per assistant message so a non-streamed final turn
        // after an earlier streamed turn is never dropped.
        printed = "";
      }
      if (event.type === "turn_end") stopReason = event.message.stopReason;
      if (event.type === "turn_limit" && !event.continuing) {
        stopReason = "maxTurns";
        if (!opts.json) {
          writeErr(
            `[turn limit] stopped after ${event.turns} turns × ${event.autoContinues + 1} batches; raise --max-turns or maxTurns in config.json\n`,
          );
        }
      }
      if (opts.json) {
        writeOut(`${serializeEvent(event)}\n`);
        return;
      }
      if (event.type === "message_update" && event.delta?.type === "text") {
        printed += event.delta.text;
        writeOut(event.delta.text);
      } else if (event.type === "tool_execution_start") {
        writeErr(`[tool] ${event.toolName} ${JSON.stringify(event.args)}\n`);
      } else if (event.type === "tool_execution_end" && event.result.isError) {
        const text = toolContentText(event.result.content);
        writeErr(`[tool error] ${text}\n`);
      }
    });

    await session.prompt(opts.prompt);
    const final = session.getLastAssistantText();
    if (opts.json) {
      writeOut(`${serializeEvent({ type: "result", text: final, stopReason })}\n`);
    } else {
      if (final.startsWith(printed)) {
        writeOut(final.slice(printed.length));
      } else if (!printed && final) {
        writeOut(final);
      }
      writeOut("\n");
    }

    if (receivedSignal !== undefined) {
      return signalExitCode(receivedSignal);
    }
    if (stopReason === "aborted") return 130;
    if (stopReason === "maxTurns") return EXIT_CODE_TURN_LIMIT;
    if (stopReason === "error") return 1;
    return 0;
  } finally {
    signalTarget.off("SIGINT", onSigint);
    signalTarget.off("SIGTERM", onSigterm);
    signalTarget.off("SIGHUP", onSighup);
    unsubscribe?.();
    await session?.dispose();
  }
}
