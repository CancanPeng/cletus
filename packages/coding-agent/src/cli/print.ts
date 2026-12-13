import type { AgentEvent } from "@cletus/agent";
import { toolContentText, type Model } from "@cletus/ai";
import type { AuthStore, CletusConfig } from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { McpManager } from "../mcp/manager.js";
import { PermissionPolicy } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import type { SessionManager } from "../session/manager.js";
import { createSessionFor } from "./helpers.js";

export type PrintOptions = {
  cwd: string;
  home: string;
  config: CletusConfig;
  auth: AuthStore;
  model: Model;
  manager: SessionManager;
  resources: ResourceLoader;
  mcp: McpManager;
  extensions: ExtensionHost;
  prompt: string;
  json: boolean;
  yolo: boolean;
};

function serializeEvent(event: AgentEvent): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(event, (_key, value: unknown) => {
      if (typeof value === "function") return "[unserializable]";
      if (value && typeof value === "object") {
        if (seen.has(value)) return "[unserializable]";
        seen.add(value);
      }
      return value;
    });
  } catch {
    return JSON.stringify({ type: "error", message: "Failed to serialize event" });
  }
}

export async function runPrint(opts: PrintOptions): Promise<number> {
  const policy = new PermissionPolicy({
    cwd: opts.cwd,
    readOnlyRoots: opts.resources.cached?.readOnlyRoots ?? [],
    allowWrite: opts.config.permissions.allowWrite,
    yolo: opts.yolo,
    interactive: false,
  });
  const session = await createSessionFor({
    ...opts,
    policy,
    onNotice: (text) => process.stderr.write(`${text}\n`),
  });
  let printed = "";
  let stopReason = "stop";
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "turn_end") stopReason = event.message.stopReason;
    if (event.type === "turn_limit" && !event.continuing) {
      stopReason = "maxTurns";
      if (!opts.json) {
        process.stderr.write(
          `[turn limit] stopped after ${event.turns} turns × ${event.autoContinues + 1} batches; raise --max-turns or maxTurns in config.json\n`,
        );
      }
    }
    if (opts.json) {
      process.stdout.write(`${serializeEvent(event)}\n`);
      return;
    }
    if (event.type === "message_update" && event.delta?.type === "text") {
      printed += event.delta.text;
      process.stdout.write(event.delta.text);
    } else if (event.type === "tool_execution_start") {
      process.stderr.write(`[tool] ${event.toolName} ${JSON.stringify(event.args)}\n`);
    } else if (event.type === "tool_execution_end" && event.result.isError) {
      const text = toolContentText(event.result.content);
      process.stderr.write(`[tool error] ${text}\n`);
    }
  });
  // Abort in-band so cleanup runs and the exit code reflects the signal.
  let signaled = false;
  const onSignal = (): void => {
    if (signaled) process.exit(130);
    signaled = true;
    session.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await session.prompt(opts.prompt);
    const final = session.getLastAssistantText();
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ type: "result", text: final, stopReason })}\n`,
      );
    } else if (final.startsWith(printed)) {
      process.stdout.write(final.slice(printed.length));
    } else if (!printed && final) {
      process.stdout.write(final);
    }
    process.stdout.write("\n");
    return stopReason === "aborted" ? 130 : stopReason === "error" ? 1 : 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    unsubscribe();
    await session.dispose();
  }
}
