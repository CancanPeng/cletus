import type { AgentEvent } from "@cletus/agent";
import { toolContentText, type Model } from "@cletus/ai";
import type { TuiApp as TuiAppType } from "@cletus/tui";
import type { AuthStore, CletusConfig } from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { McpManager } from "../mcp/manager.js";
import { PermissionPolicy, type ConfirmFn } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import { buildProjection } from "../session/context.js";
import { headerFor } from "../session/header.js";
import type { SessionManager } from "../session/manager.js";
import type { AgentSession, CompactionProgress } from "../session/session.js";
import { projectionBlocks } from "../session/transcript.js";
import { shortTokens } from "../session/usage.js";
import {
  contextLabel,
  createSessionFor,
  eventText,
  eventThinking,
  formatDuration,
  gitBranch,
} from "./helpers.js";
import { createSlashCommands, type AttachOptions } from "./slash-commands.js";

export type TuiOptions = {
  cwd: string;
  home: string;
  config: CletusConfig;
  auth: AuthStore;
  model: Model;
  manager: SessionManager;
  resources: ResourceLoader;
  mcp: McpManager;
  extensions: ExtensionHost;
  yolo: boolean;
};

/**
 * Construct the TUI PermissionPolicy. Always interactive so `--yolo` skips
 * prompts while `/yolo off` properly restores confirmation modals.
 */
export function createTuiPermissionPolicy(opts: {
  cwd: string;
  readOnlyRoots: string[];
  allowWrite: string[];
  yolo: boolean;
  confirm: ConfirmFn;
}): PermissionPolicy {
  return new PermissionPolicy({
    cwd: opts.cwd,
    readOnlyRoots: opts.readOnlyRoots,
    allowWrite: opts.allowWrite,
    yolo: opts.yolo,
    interactive: true,
    confirm: opts.confirm,
  });
}

export async function runTui(opts: TuiOptions): Promise<number> {
  const { TuiApp, getTheme, KeybindingsManager } = await import("@cletus/tui");
  let currentTheme = getTheme(opts.config.tui.theme, opts.config.tui.symbols);
  let app: TuiAppType | undefined;
  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let assistantId: string | undefined;
  let assistantText = "";
  let thinkingText = "";
  let blockCounter = 0;
  let conversationStart: number | undefined;
  let lastDuration: string | undefined;
  const toolStarts = new Map<string, number>();
  let branch = await gitBranch(opts.cwd);

  const refreshHeader = async (): Promise<void> => {
    branch = await gitBranch(opts.cwd);
    if (session) app?.setHeader(headerFor(opts.cwd, session.model, branch, currentTheme));
  };

  const updateTheme = async (): Promise<void> => {
    currentTheme = getTheme(opts.config.tui.theme, opts.config.tui.symbols);
    app?.setTheme(currentTheme);
    await refreshHeader();
  };

  const confirm: ConfirmFn = async (req) =>
    app ? app.confirm("Permission required", req.summary) : "deny";

  let compactionBlockId: string | undefined;
  const onCompaction = (event: CompactionProgress): void => {
    if (event.type === "start") {
      if (compactionBlockId) return; // one bar at a time
      compactionBlockId = `compact-${Date.now()}`;
      app?.appendBlock({
        id: compactionBlockId,
        kind: "progress",
        label: "Compacting context",
        status: "running",
        startedAt: Date.now(),
      });
      return;
    }
    const id = compactionBlockId;
    compactionBlockId = undefined;
    if (!id) return;
    if (event.type === "done") {
      app?.updateBlock(id, {
        kind: "progress",
        status: "done",
        detail: `${shortTokens(event.tokensBefore)} → ${shortTokens(event.tokensAfter)}`,
      });
    } else {
      app?.updateBlock(id, { kind: "progress", status: "error", detail: event.message });
    }
  };

  const policy = createTuiPermissionPolicy({
    cwd: opts.cwd,
    readOnlyRoots: opts.resources.cached?.readOnlyRoots ?? [],
    allowWrite: opts.config.permissions.allowWrite,
    yolo: opts.yolo,
    confirm,
  });

  const mapEvent = (event: AgentEvent): void => {
    if (!app || !session) return;
    if (event.type === "message_start" && event.message.role === "assistant") {
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: "thinking",
        context: contextLabel(session),
      });
      assistantId = `a${blockCounter++}`;
      assistantText = "";
      thinkingText = "";
      app.appendBlock({ id: assistantId, kind: "assistant", text: "", thinking: "" });
    } else if (event.type === "message_update" && event.delta?.type === "text") {
      if (!assistantId) {
        assistantId = `a${blockCounter++}`;
        app.appendBlock({ id: assistantId, kind: "assistant", text: "", thinking: "" });
      }
      assistantText += event.delta.text;
      app.updateBlock(assistantId, {
        kind: "assistant",
        text: assistantText,
        thinking: thinkingText,
      });
    } else if (event.type === "message_update" && event.delta?.type === "thinking") {
      if (!assistantId) {
        assistantId = `a${blockCounter++}`;
        app.appendBlock({ id: assistantId, kind: "assistant", text: "", thinking: "" });
      }
      thinkingText += event.delta.text;
      app.updateBlock(assistantId, {
        kind: "assistant",
        text: assistantText,
        thinking: thinkingText,
      });
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const text = eventText(event.message);
      const thinking = eventThinking(event.message);
      if (text) assistantText = text;
      if (thinking) thinkingText = thinking;
      if (text || thinking) {
        if (!assistantId) {
          assistantId = `a${blockCounter++}`;
          app.appendBlock({ id: assistantId, kind: "assistant", text, thinking, done: true });
        } else {
          app.updateBlock(assistantId, {
            kind: "assistant",
            text: assistantText,
            thinking: thinkingText,
            done: true,
          });
        }
      }
      if (event.message.stopReason === "error") {
        app.notify(event.message.errorMessage ?? "Model error", "error");
      }
    } else if (event.type === "turn_limit") {
      app.notify(
        event.continuing
          ? `Reached ${event.turns} turns — continuing (${event.autoContinues} extra batch)`
          : `Stopped after ${event.turns} turns × ${event.autoContinues + 1} batches. Send another message to keep going, or raise maxTurns in ~/.cletus/config.json`,
        event.continuing ? "warn" : "error",
      );
    } else if (event.type === "tool_execution_start") {
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: `running ${event.toolName}`,
        context: contextLabel(session),
      });
      toolStarts.set(event.toolCallId, Date.now());
      app.appendBlock({
        id: `t${event.toolCallId}`,
        kind: "tool",
        name: event.toolName,
        argsSummary: JSON.stringify(event.args, null, 2) ?? "{}",
        output: "",
        isError: false,
        expanded: false,
        status: "running",
        startedAt: Date.now(),
      });
    } else if (event.type === "tool_execution_update") {
      const text = toolContentText(event.partial.content);
      app.updateBlock(`t${event.toolCallId}`, { kind: "tool", output: text });
    } else if (event.type === "tool_execution_end") {
      const text = toolContentText(event.result.content);
      const started = toolStarts.get(event.toolCallId);
      toolStarts.delete(event.toolCallId);
      app.updateBlock(`t${event.toolCallId}`, {
        kind: "tool",
        output: text,
        isError: event.result.isError === true,
        status: event.result.isError === true ? "error" : "success",
        ...(started ? { duration: formatDuration(Date.now() - started) } : {}),
      });
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: "thinking",
        context: contextLabel(session),
      });
    } else if (event.type === "turn_end") {
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: String(event.message.usage.totalTokens),
        queue: session.agent.queuedMessageCount,
        activity: "thinking",
        context: contextLabel(session),
      });
    } else if (event.type === "agent_end") {
      lastDuration = conversationStart
        ? formatDuration(Date.now() - conversationStart)
        : undefined;
      conversationStart = undefined;
      app.setStatus({
        busy: false,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: 0,
        context: contextLabel(session),
        ...(lastDuration ? { duration: lastDuration } : {}),
      });
      if (lastDuration) app.notify(`Finished in ${lastDuration}`);
      assistantId = undefined;
    }
  };

  const attach = async (
    manager: SessionManager,
    options?: AttachOptions,
  ): Promise<void> => {
    policy.resetSession();
    if (options?.restoreStartupYolo) {
      policy.setYolo(opts.yolo);
    }
    app?.setYolo(policy.yolo);
    if (session) {
      unsubscribe?.();
      await session.dispose();
    }
    session = await createSessionFor({
      cwd: opts.cwd,
      home: opts.home,
      config: opts.config,
      auth: opts.auth,
      model: opts.model,
      manager,
      resources: opts.resources,
      policy,
      mcp: opts.mcp,
      extensions: opts.extensions,
      onNotice: (text, level) => app?.notify(text, level),
      onCompaction,
    });
    unsubscribe = session.subscribe(mapEvent);
    app?.setHeader(headerFor(opts.cwd, session.model, branch, currentTheme));
    // Switching sessions (/new, /resume, /fork) emits no agent event, so the
    // status bar would keep the previous session's token count and duration.
    // Reset them to the new session's context usage.
    conversationStart = undefined;
    lastDuration = undefined;
    app?.setStatus({
      busy: false,
      model: session.model.ref ?? session.model.id,
      tokens: "",
      queue: 0,
      context: contextLabel(session),
    });
  };

  // A fork starts from a projection, not from events, so the transcript has to
  // be rebuilt from the new branch. Replayed blocks carry their own ids, so
  // later streaming updates never collide with them.
  const renderHistory = (manager: SessionManager): void => {
    app?.clearTranscript();
    assistantId = undefined;
    assistantText = "";
    thinkingText = "";
    if (!app) return;
    for (const block of projectionBlocks(buildProjection(manager).messages)) {
      app.appendBlock(block);
    }
  };

  const { commands } = createSlashCommands({
    cwd: opts.cwd,
    home: opts.home,
    config: opts.config,
    auth: opts.auth,
    resources: opts.resources,
    mcp: opts.mcp,
    extensions: opts.extensions,
    policy,
    getApp: () => app,
    getSession: () => session,
    attach,
    renderHistory,
    refreshHeader,
    updateTheme,
    getLastDuration: () => lastDuration,
    startConversation: () => {
      conversationStart = Date.now();
      lastDuration = undefined;
      return conversationStart;
    },
  });

  const done = Promise.withResolvers<void>();
  const keybindings = new KeybindingsManager(opts.config.tui.keybindings);
  app = new TuiApp({
    header: "cletus",
    theme: currentTheme,
    keybindings,
    showThinking: opts.config.tui.showThinking,
    submit: async (text, images) => {
      if (!session) return;
      await refreshHeader();
      if (session.agent.state.isStreaming) {
        session.steer(text, images);
        return;
      }
      conversationStart = Date.now();
      lastDuration = undefined;
      app?.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: "thinking",
        context: contextLabel(session),
        startedAt: conversationStart,
      });
      try {
        await session.prompt(text, images);
      } finally {
        app?.setStatus({
          busy: false,
          model: session.model.ref ?? session.model.id,
          tokens: "",
          queue: session.agent.queuedMessageCount,
          context: contextLabel(session),
          ...(lastDuration ? { duration: lastDuration } : {}),
        });
      }
    },
    followUp: (text, images) => session?.followUp(text, images),
    attachImage: async (bytes, mediaType) => {
      if (!session) return undefined;
      return session.manager.saveAttachment(bytes, mediaType === "image/png" ? "png" : "jpg");
    },
    abort: () => session?.abort(),
    commands,
    history: [],
    onExit: () => done.resolve(),
  });

  await attach(opts.manager);
  await app.start();
  app.setYolo(policy.yolo);
  if (session) {
    app.setStatus({
      busy: false,
      model: session.model.ref ?? session.model.id,
      tokens: "",
      queue: 0,
      context: contextLabel(session),
    });
  }
  void opts.mcp
    .start()
    .then(() => {
      session?.refreshTools();
      const tools = opts.mcp.getTools().length;
      if (tools > 0) app?.notify(`MCP ready · ${tools} tools`);
    })
    .catch((error: unknown) => {
      app?.notify(
        `MCP startup failed: ${error instanceof Error ? error.message : String(error)}`,
        "warn",
      );
    });
  await done.promise;
  unsubscribe?.();
  await session?.dispose();
  return 0;
}
