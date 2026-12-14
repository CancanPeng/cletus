import type { AgentEvent } from "@cletus/agent";
import { toolContentText, type ImageAttachment, type Model } from "@cletus/ai";
import type { TuiApp as TuiAppType, TuiAppOptions } from "@cletus/tui";
import { configPath, type AuthStore, type CletusConfig } from "../config.js";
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
  signalExitCode,
  type CliSignal,
  type CreateSessionOptions,
  type SignalTarget,
} from "./helpers.js";
import {
  createSlashCommands,
  type AttachOptions,
  type SlashPromptRequest,
} from "./slash-commands.js";

export type TuiOptions = {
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
  yolo: boolean;
  /** Optional positional prompt to submit automatically once the TUI has started (H44). */
  initialPrompt?: string | undefined;
  /** Optional test seams; omitted in production CLI runs. */
  signalTarget?: SignalTarget;
  createApp?: (options: TuiAppOptions) => Promise<TuiAppType> | TuiAppType;
  createSession?: (opts: CreateSessionOptions) => Promise<AgentSession>;
  getBranch?: (cwd: string) => Promise<string | undefined>;
  editorResolver?: (env: NodeJS.ProcessEnv) => string | undefined;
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

export type TuiEventMapperDeps = {
  home: string;
  getApp: () => TuiAppType | undefined;
  getSession: () => AgentSession | undefined;
};

export type TuiEventMapper = {
  mapEvent: (event: AgentEvent) => void;
  onCompaction: (event: CompactionProgress) => void;
  resetTurnState: () => void;
  startConversation: () => number;
  nextBlockId: (prefix: string) => string;
  getConversationStart: () => number | undefined;
  getLastDuration: () => string | undefined;
  getActivity: () => string;
  setActivity: (activity: string) => void;
};

/**
 * Maps AgentEvent and CompactionProgress streams onto TuiApp blocks/status.
 * Extracted for direct unit testing of transcript-sync invariants:
 * - Lazy assistant block creation so tool-only turns never leave an empty streaming block.
 * - Unique monotonic block IDs per tool execution so reused provider `toolCallId`s
 *   never overwrite earlier tool cards.
 * - Complete reset of turn buffers, tool start tracking, and compaction state on session switch.
 */
export function createTuiEventMapper(deps: TuiEventMapperDeps): TuiEventMapper {
  let assistantId: string | undefined;
  let assistantText = "";
  let thinkingText = "";
  let blockCounter = 0;
  let conversationStart: number | undefined;
  let lastDuration: string | undefined;
  let currentActivity = "thinking";
  let compactionBlockId: string | undefined;
  const toolBlocks = new Map<string, { blockId: string; startedAt: number }>();

  const nextBlockId = (prefix: string): string => `${prefix}${blockCounter++}`;

  const resetTurnState = (): void => {
    compactionBlockId = undefined;
    toolBlocks.clear();
    assistantId = undefined;
    assistantText = "";
    thinkingText = "";
    conversationStart = undefined;
    lastDuration = undefined;
    currentActivity = "thinking";
  };

  const startConversation = (): number => {
    conversationStart = Date.now();
    lastDuration = undefined;
    currentActivity = "thinking";
    return conversationStart;
  };

  const onCompaction = (event: CompactionProgress): void => {
    const app = deps.getApp();
    if (event.type === "start") {
      if (compactionBlockId) return; // one bar at a time
      compactionBlockId = `compact-${Date.now()}-${blockCounter++}`;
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

  const mapEvent = (event: AgentEvent): void => {
    const app = deps.getApp();
    const session = deps.getSession();
    if (!app || !session) return;

    if (event.type === "message_start" && event.message.role === "assistant") {
      currentActivity = "thinking";
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: currentActivity,
        context: contextLabel(session),
        ...(conversationStart !== undefined ? { startedAt: conversationStart } : {}),
      });
      // Do NOT eagerly append an empty assistant block here; tool-only turns
      // emit no text/thinking deltas and would leave a stray empty streaming block.
      assistantId = undefined;
      assistantText = "";
      thinkingText = "";
    } else if (event.type === "message_update" && event.delta?.type === "text") {
      if (!event.delta.text && !assistantId) return;
      assistantText += event.delta.text;
      if (!assistantId) {
        assistantId = nextBlockId("a");
        app.appendBlock({
          id: assistantId,
          kind: "assistant",
          text: assistantText,
          thinking: thinkingText,
        });
      } else {
        app.updateBlock(assistantId, {
          kind: "assistant",
          text: assistantText,
          thinking: thinkingText,
        });
      }
    } else if (event.type === "message_update" && event.delta?.type === "thinking") {
      if (!event.delta.text && !assistantId) return;
      thinkingText += event.delta.text;
      if (!assistantId) {
        assistantId = nextBlockId("a");
        app.appendBlock({
          id: assistantId,
          kind: "assistant",
          text: assistantText,
          thinking: thinkingText,
        });
      } else {
        app.updateBlock(assistantId, {
          kind: "assistant",
          text: assistantText,
          thinking: thinkingText,
        });
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const text = eventText(event.message);
      const thinking = eventThinking(event.message);
      if (text) assistantText = text;
      if (thinking) thinkingText = thinking;
      if (assistantText || thinkingText) {
        if (!assistantId) {
          assistantId = nextBlockId("a");
          app.appendBlock({
            id: assistantId,
            kind: "assistant",
            text: assistantText,
            thinking: thinkingText,
            done: true,
          });
        } else {
          app.updateBlock(assistantId, {
            kind: "assistant",
            text: assistantText,
            thinking: thinkingText,
            done: true,
          });
        }
      }
      assistantId = undefined;
      assistantText = "";
      thinkingText = "";
      if (event.message.stopReason === "error") {
        app.notify(event.message.errorMessage ?? "Model error", "error");
      }
    } else if (event.type === "turn_limit") {
      app.notify(
        event.continuing
          ? `Reached ${event.turns} turns — continuing (${event.autoContinues} extra batch)`
          : `Stopped after ${event.turns} turns × ${event.autoContinues + 1} batches. Send another message to keep going, or raise maxTurns in ${configPath(deps.home)}`,
        event.continuing ? "warn" : "error",
      );
    } else if (event.type === "tool_execution_start") {
      currentActivity = `running ${event.toolName}`;
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: currentActivity,
        context: contextLabel(session),
        ...(conversationStart !== undefined ? { startedAt: conversationStart } : {}),
      });
      const startedAt = Date.now();
      const blockId = `${nextBlockId("t")}-${event.toolCallId}`;
      toolBlocks.set(event.toolCallId, { blockId, startedAt });
      app.appendBlock({
        id: blockId,
        kind: "tool",
        name: event.toolName,
        argsSummary: JSON.stringify(event.args, null, 2) ?? "{}",
        output: "",
        isError: false,
        expanded: false,
        status: "running",
        startedAt,
      });
    } else if (event.type === "tool_execution_update") {
      const active = toolBlocks.get(event.toolCallId);
      if (active) {
        const text = toolContentText(event.partial.content);
        app.updateBlock(active.blockId, { kind: "tool", output: text });
      }
    } else if (event.type === "tool_execution_end") {
      const active = toolBlocks.get(event.toolCallId);
      toolBlocks.delete(event.toolCallId);
      if (active) {
        const text = toolContentText(event.result.content);
        app.updateBlock(active.blockId, {
          kind: "tool",
          output: text,
          isError: event.result.isError === true,
          status: event.result.isError === true ? "error" : "success",
          duration: formatDuration(Date.now() - active.startedAt),
        });
      }
      currentActivity = "thinking";
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: currentActivity,
        context: contextLabel(session),
        ...(conversationStart !== undefined ? { startedAt: conversationStart } : {}),
      });
    } else if (event.type === "turn_end") {
      currentActivity = "thinking";
      app.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: String(event.message.usage.totalTokens),
        queue: session.agent.queuedMessageCount,
        activity: currentActivity,
        context: contextLabel(session),
        ...(conversationStart !== undefined ? { startedAt: conversationStart } : {}),
      });
    } else if (event.type === "agent_end") {
      lastDuration = conversationStart
        ? formatDuration(Date.now() - conversationStart)
        : undefined;
      conversationStart = undefined;
      currentActivity = "thinking";
      app.setStatus({
        busy: false,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        context: contextLabel(session),
        ...(lastDuration ? { duration: lastDuration } : {}),
      });
      if (lastDuration) app.notify(`Finished in ${lastDuration}`);
      assistantId = undefined;
      assistantText = "";
      thinkingText = "";
    }
  };

  return {
    mapEvent,
    onCompaction,
    resetTurnState,
    startConversation,
    nextBlockId,
    getConversationStart: () => conversationStart,
    getLastDuration: () => lastDuration,
    getActivity: () => currentActivity,
    setActivity: (activity: string) => {
      currentActivity = activity;
    },
  };
}

export async function runTui(opts: TuiOptions): Promise<number> {
  const { TuiApp, getTheme, KeybindingsManager } = await import("@cletus/tui");
  const signalTarget = opts.signalTarget ?? process;
  const makeSession = opts.createSession ?? createSessionFor;
  const resolveBranch = opts.getBranch ?? gitBranch;

  let currentTheme = getTheme(opts.config.tui.theme, opts.config.tui.symbols);
  let app: TuiAppType | undefined;
  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let branch = await resolveBranch(opts.cwd);

  // Lifecycle & concurrency guards
  let exited = false;
  let exitCode = 0;
  let appStarted = false;
  let activeSubmit: symbol | undefined;
  let externalEditDepth = 0;
  let pendingMcpRefresh = false;
  let pendingAgentReload = false;

  const isBusy = (): boolean =>
    activeSubmit !== undefined || session?.agent.state.isStreaming === true;

  const mapper = createTuiEventMapper({
    home: opts.home,
    getApp: () => app,
    getSession: () => session,
  });

  const refreshHeader = async (): Promise<void> => {
    branch = await resolveBranch(opts.cwd);
    if (!exited && session) {
      app?.setHeader(headerFor(opts.cwd, session.model, branch, currentTheme));
    }
  };

  const updateTheme = async (): Promise<void> => {
    currentTheme = getTheme(opts.config.tui.theme, opts.config.tui.symbols);
    app?.setTheme(currentTheme);
    await refreshHeader();
  };

  const confirm: ConfirmFn = async (req) =>
    app && !exited ? app.confirm("Permission required", req.summary) : "deny";

  const policy = createTuiPermissionPolicy({
    cwd: opts.cwd,
    readOnlyRoots: opts.resources.cached?.readOnlyRoots ?? [],
    allowWrite: opts.config.permissions.allowWrite,
    yolo: opts.yolo,
    confirm,
  });

  const applyMcpReady = (): void => {
    if (exited || !session) return;
    pendingMcpRefresh = false;
    session.refreshTools();
    const tools = opts.mcp.getTools().length;
    if (tools > 0) app?.notify(`MCP ready · ${tools} tools`);
  };

  const flushDeferredPostTurnWork = (): void => {
    if (exited || isBusy() || !session) return;
    const targetSession = session;
    if (pendingMcpRefresh) {
      applyMcpReady();
    }
    if (pendingAgentReload) {
      pendingAgentReload = false;
      void targetSession
        .reloadAgents()
        .then(() => {
          if (!exited && session === targetSession) {
            app?.notify("Agents reloaded");
          }
        })
        .catch((error: unknown) => {
          if (!exited && session === targetSession) {
            app?.notify(error instanceof Error ? error.message : String(error), "error");
          }
        });
    }
  };

  const setIdleStatus = (targetSession: AgentSession): void => {
    if (exited || session !== targetSession) return;
    const lastDuration = mapper.getLastDuration();
    app?.setStatus({
      busy: false,
      model: targetSession.model.ref ?? targetSession.model.id,
      tokens: "",
      queue: targetSession.agent.queuedMessageCount,
      context: contextLabel(targetSession),
      ...(lastDuration ? { duration: lastDuration } : {}),
    });
  };

  const setBusyStatus = (targetSession: AgentSession, activity: string): void => {
    if (exited || session !== targetSession) return;
    mapper.setActivity(activity);
    const startedAt = mapper.getConversationStart();
    app?.setStatus({
      busy: true,
      model: targetSession.model.ref ?? targetSession.model.id,
      tokens: "",
      queue: targetSession.agent.queuedMessageCount,
      activity,
      context: contextLabel(targetSession),
      ...(startedAt !== undefined ? { startedAt } : {}),
    });
  };

  // Unified submit handler with a synchronous submitting lock (H51) so rapid
  // double-submits during await refreshHeader() or extension input hooks route
  // to session.steer() instead of racing session.prompt() or clearing busy early.
  const handleSubmit = async (text: string, images?: ImageAttachment[]): Promise<void> => {
    if (!session || exited) return;
    if (isBusy()) {
      session.steer(text, images);
      setBusyStatus(session, mapper.getActivity());
      return;
    }
    const token = Symbol("submit");
    activeSubmit = token;
    const targetSession = session;
    mapper.startConversation();
    setBusyStatus(targetSession, "thinking");
    try {
      await refreshHeader();
      if (exited || session !== targetSession) return;
      await targetSession.prompt(text, images);
    } finally {
      if (activeSubmit === token) {
        activeSubmit = undefined;
        setIdleStatus(targetSession);
        flushDeferredPostTurnWork();
      }
    }
  };

  // Shared submit lifecycle for skill and prompt-template slash commands so
  // both participate in the synchronous submitting lock and busy/duration flow.
  const runSlashPrompt = async (request: SlashPromptRequest): Promise<void> => {
    if (!session || exited) return;
    if (isBusy()) {
      app?.notify(request.busyMessage, "warn");
      return;
    }
    const token = Symbol("slash-submit");
    activeSubmit = token;
    const targetSession = session;
    let enteredBusy = false;
    try {
      await request.run({
        appendUserBlock: (text) => {
          if (exited || session !== targetSession) return;
          app?.appendBlock({
            id: mapper.nextBlockId("u"),
            kind: "user",
            text,
          });
        },
        setBusyActivity: (activity) => {
          if (exited || session !== targetSession) return;
          if (!enteredBusy) {
            enteredBusy = true;
            mapper.startConversation();
          }
          setBusyStatus(targetSession, activity);
        },
        submitText: async (promptText) => {
          await refreshHeader();
          if (exited || session !== targetSession) return;
          await targetSession.prompt(promptText);
        },
      });
    } catch (error) {
      if (!exited) {
        app?.notify(error instanceof Error ? error.message : String(error), "error");
      }
    } finally {
      if (activeSubmit === token) {
        activeSubmit = undefined;
        if (enteredBusy) {
          setIdleStatus(targetSession);
        }
        flushDeferredPostTurnWork();
      }
    }
  };

  const resetTranscript = (): void => {
    app?.clearTranscript();
    mapper.resetTurnState();
  };

  // A fork or resumed session starts from a projection rather than events, so
  // the transcript is rebuilt from the branch. Replayed blocks carry their own
  // ids so later streaming updates never collide with them.
  const renderHistory = (manager: SessionManager): void => {
    resetTranscript();
    if (!app) return;
    for (const block of projectionBlocks(buildProjection(manager).messages)) {
      app.appendBlock(block);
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
      unsubscribe = undefined;
      await session.dispose();
      session = undefined;
    }
    mapper.resetTurnState();
    pendingMcpRefresh = false;
    pendingAgentReload = false;

    session = await makeSession({
      cwd: opts.cwd,
      home: opts.home,
      config: opts.config,
      ...(opts.maxTurnsOverride !== undefined
        ? { maxTurnsOverride: opts.maxTurnsOverride }
        : {}),
      auth: opts.auth,
      model: opts.model,
      manager,
      resources: opts.resources,
      policy,
      mcp: opts.mcp,
      extensions: opts.extensions,
      onNotice: (text, level) => app?.notify(text, level),
      onCompaction: mapper.onCompaction,
    });
    unsubscribe = session.subscribe(mapper.mapEvent);
    app?.setHeader(headerFor(opts.cwd, session.model, branch, currentTheme));
    // Switching sessions (/new, /resume, /fork) emits no agent event, so the
    // status bar would keep the previous session's token count and duration.
    // Reset them to the new session's context usage.
    app?.setStatus({
      busy: false,
      model: session.model.ref ?? session.model.id,
      tokens: "",
      queue: 0,
      context: contextLabel(session),
    });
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
    resetTranscript,
    refreshHeader,
    updateTheme,
    getLastDuration: () => mapper.getLastDuration(),
    startConversation: () => mapper.startConversation(),
    isBusy,
    runSlashPrompt,
    deferAgentReload: () => {
      pendingAgentReload = true;
    },
    runExternalEdit: async (edit) => {
      externalEditDepth += 1;
      try {
        await edit();
      } finally {
        externalEditDepth -= 1;
      }
    },
    ...(opts.editorResolver ? { editorResolver: opts.editorResolver } : {}),
  });

  const done = Promise.withResolvers<void>();
  const history: string[] = [];
  const keybindings = new KeybindingsManager(opts.config.tui.keybindings);
  const appOptions: TuiAppOptions = {
    header: "cletus",
    theme: currentTheme,
    keybindings,
    showThinking: opts.config.tui.showThinking,
    submit: handleSubmit,
    followUp: (text, images) => {
      if (!session || exited) return;
      session.followUp(text, images);
      if (isBusy()) {
        setBusyStatus(session, mapper.getActivity());
      }
    },
    attachImage: async (bytes, mediaType) => {
      if (!session || exited) return undefined;
      return session.manager.saveAttachment(bytes, mediaType === "image/png" ? "png" : "jpg");
    },
    abort: () => session?.abort(),
    commands,
    history,
    onExit: () => {
      exited = true;
      done.resolve();
    },
  };
  app = opts.createApp ? await opts.createApp(appOptions) : new TuiApp(appOptions);

  // H45 (CLI side): handle SIGTERM, SIGHUP, and external/non-raw SIGINT so
  // session/mcp/extensions cleanup always runs exactly once and exits with
  // conventional POSIX signal codes (129 SIGHUP, 130 SIGINT, 143 SIGTERM).
  const handleSignal = (signal: CliSignal): void => {
    if (signal === "SIGINT" && externalEditDepth > 0) {
      // External editor owns the TTY (EditorHandoff H40); let it handle Ctrl+C.
      return;
    }
    if (exitCode === 0) {
      exitCode = signalExitCode(signal);
    }
    exited = true;
    session?.abort();
    if (appStarted) {
      try {
        app?.stop();
      } catch {
        // Ignore renderer teardown errors during signal shutdown.
      }
    }
    done.resolve();
  };
  const onSigint = (): void => handleSignal("SIGINT");
  const onSigterm = (): void => handleSignal("SIGTERM");
  const onSighup = (): void => handleSignal("SIGHUP");

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      exited = true;
      signalTarget.off("SIGINT", onSigint);
      signalTarget.off("SIGTERM", onSigterm);
      signalTarget.off("SIGHUP", onSighup);
      const unsub = unsubscribe;
      unsubscribe = undefined;
      unsub?.();
      const activeSession = session;
      session = undefined;
      await activeSession?.dispose();
    })();
    return cleanupPromise;
  };

  signalTarget.on("SIGINT", onSigint);
  signalTarget.on("SIGTERM", onSigterm);
  signalTarget.on("SIGHUP", onSighup);

  try {
    // H43: replay restored conversation history BEFORE attach() so startup
    // warnings emitted during AgentSession.create() remain visible below history.
    if (buildProjection(opts.manager).messages.length > 0) {
      renderHistory(opts.manager);
    } else {
      mapper.resetTurnState();
    }

    await attach(opts.manager);
    if (exited) return exitCode;

    await app.start();
    appStarted = true;
    if (exited) {
      try {
        app.stop();
      } catch {
        // Ignore renderer teardown errors during signal shutdown.
      }
      return exitCode;
    }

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
        if (exited) return;
        if (isBusy() || !session) {
          pendingMcpRefresh = true;
          return;
        }
        applyMcpReady();
      })
      .catch((error: unknown) => {
        if (exited) return;
        app?.notify(
          `MCP startup failed: ${error instanceof Error ? error.message : String(error)}`,
          "warn",
        );
      });

    // H44: submit any positional prompt once the TUI has started.
    const initialPrompt = opts.initialPrompt?.trim();
    if (initialPrompt && !exited) {
      history.push(initialPrompt);
      app.appendBlock({
        id: mapper.nextBlockId("u"),
        kind: "user",
        text: initialPrompt,
      });
      void handleSubmit(initialPrompt).catch((error: unknown) => {
        if (!exited) {
          app?.notify(error instanceof Error ? error.message : String(error), "error");
        }
      });
    }

    await done.promise;
    return exitCode;
  } finally {
    await cleanup();
  }
}
