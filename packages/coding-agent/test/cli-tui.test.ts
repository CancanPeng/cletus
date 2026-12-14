import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@cletus/agent";
import type { Model } from "@cletus/ai";
import type {
  ManagedTab,
  NoticeLevel,
  SlashCommand,
  TranscriptBlock,
  TuiApp as TuiAppType,
  TuiAppOptions,
  TuiStatus,
} from "@cletus/tui";
import { BUILTIN_COMMANDS } from "../src/cli/args.js";
import type { CliSignal, SignalTarget } from "../src/cli/helpers.js";
import { createSlashCommands, type AttachOptions } from "../src/cli/slash-commands.js";
import {
  createTuiEventMapper,
  createTuiPermissionPolicy,
  runTui,
} from "../src/cli/tui-runner.js";
import { configPath, createDefaultConfig, loadConfig } from "../src/config.js";
import type { ExtensionHost } from "../src/extensions/host.js";
import type { ExtensionCommand } from "../src/extensions/types.js";
import type { McpManager } from "../src/mcp/manager.js";
import type {
  LoadedResources,
  PromptTemplate,
  ResourceLoader,
  Skill,
} from "../src/resources/index.js";
import { SessionManager } from "../src/session/manager.js";
import type { AgentSession } from "../src/session/session.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(prefix = "cletus-cli-tui-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const MODEL_A: Model = {
  id: "model-a",
  ref: "openai/model-a",
  name: "Model A",
  provider: "openai",
  baseUrl: "http://127.0.0.1:1/v1",
  contextWindow: 128000,
  maxOutputTokens: 4096,
};

const MODEL_B: Model = {
  id: "model-b",
  ref: "openai/model-b",
  name: "Model B",
  provider: "openai",
  baseUrl: "http://127.0.0.1:1/v1",
  contextWindow: 256000,
  maxOutputTokens: 8192,
};

function makeSignalTarget(): SignalTarget & { emitSignal: (sig: CliSignal) => void } {
  const emitter = new EventEmitter();
  return {
    on: (sig, fn) => emitter.on(sig, fn),
    off: (sig, fn) => emitter.off(sig, fn),
    emitSignal: (sig) => {
      emitter.emit(sig);
    },
  };
}

type FakeTuiApp = {
  app: TuiAppType;
  options: TuiAppOptions;
  blocks: TranscriptBlock[];
  notices: Array<{ text: string; level: NoticeLevel }>;
  statuses: TuiStatus[];
  commands: SlashCommand[];
  started: boolean;
  stoppedCount: number;
  clearCount: number;
  headers: string[];
  setManageTabsHandler: (fn: (title: string, tabs: ManagedTab[]) => Promise<void>) => void;
  setEditFileHandler: (fn: (path: string, editor: string) => Promise<void>) => void;
  setSelectHandler: (
    fn: (title: string, items: Array<{ label: string; value: string }>) => Promise<string | undefined>,
  ) => void;
};

function createFakeTuiApp(options: TuiAppOptions): FakeTuiApp {
  const blocks: TranscriptBlock[] = [];
  const notices: Array<{ text: string; level: NoticeLevel }> = [];
  const statuses: TuiStatus[] = [];
  const headers: string[] = [];
  let manageTabsHandler: (title: string, tabs: ManagedTab[]) => Promise<void> = async () =>
    undefined;
  let editFileHandler: (path: string, editor: string) => Promise<void> = async () => undefined;
  let selectHandler: (
    title: string,
    items: Array<{ label: string; value: string }>,
  ) => Promise<string | undefined> = async (_t, items) => items[0]?.value;

  const state: FakeTuiApp = {
    app: undefined as unknown as TuiAppType,
    options,
    blocks,
    notices,
    statuses,
    commands: options.commands,
    started: false,
    stoppedCount: 0,
    clearCount: 0,
    headers,
    setManageTabsHandler: (fn) => {
      manageTabsHandler = fn;
    },
    setEditFileHandler: (fn) => {
      editFileHandler = fn;
    },
    setSelectHandler: (fn) => {
      selectHandler = fn;
    },
  };

  let stopped = false;
  const app = {
    start: async () => {
      state.started = true;
    },
    stop: () => {
      state.stoppedCount += 1;
      if (stopped) return;
      stopped = true;
      options.onExit?.();
    },
    appendBlock: (block: TranscriptBlock) => {
      const idx = blocks.findIndex((b) => b.id === block.id);
      if (idx >= 0) blocks[idx] = { ...blocks[idx]!, ...block } as TranscriptBlock;
      else blocks.push(block);
    },
    updateBlock: (id: string, patch: Partial<TranscriptBlock>) => {
      const idx = blocks.findIndex((b) => b.id === id);
      if (idx >= 0) blocks[idx] = { ...blocks[idx]!, ...patch } as TranscriptBlock;
    },
    clearTranscript: () => {
      state.clearCount += 1;
      blocks.length = 0;
    },
    setStatus: (status: TuiStatus) => {
      statuses.push(status);
    },
    setHeader: (header: string) => {
      headers.push(header);
    },
    setTheme: () => undefined,
    setYolo: () => undefined,
    setShowThinking: () => undefined,
    setVerbose: () => undefined,
    isVerbose: () => false,
    notify: (text: string, level: NoticeLevel = "info") => {
      notices.push({ text, level });
      blocks.push({ id: `notice-${blocks.length}`, kind: "notice", text, level });
    },
    confirm: async () => "allow" as const,
    select: (title: string, items: Array<{ label: string; value: string }>) =>
      selectHandler(title, items),
    manageTabs: (title: string, tabs: ManagedTab[]) => manageTabsHandler(title, tabs),
    editFile: (path: string, editor: string) => editFileHandler(path, editor),
    addCommand: (cmd: SlashCommand) => {
      if (options.commands.some((c) => c.name === cmd.name)) return;
      options.commands.push(cmd);
    },
    removeCommand: (name: string) => {
      const idx = options.commands.findIndex((c) => c.name === name);
      if (idx >= 0) options.commands.splice(idx, 1);
    },
    getKeybindings: () => options.keybindings,
  } as unknown as TuiAppType;

  state.app = app;
  return state;
}

function makeFakeSession(opts: {
  manager: SessionManager;
  model?: Model;
  onPrompt?: (text: string) => Promise<void>;
  onReload?: () => Promise<void>;
  onReloadAgents?: () => Promise<void>;
}) {
  let isStreaming = false;
  let queued = 0;
  let listener: ((event: AgentEvent) => void) | undefined;
  let currentModel = opts.model ?? MODEL_A;

  const prompts: string[] = [];
  const steers: string[] = [];
  const followUps: string[] = [];
  const refreshTools = vi.fn();
  const dispose = vi.fn(async () => undefined);
  const abort = vi.fn();
  const reloadAgents = vi.fn(async () => {
    await opts.onReloadAgents?.();
  });
  const reload = vi.fn(async () => {
    await opts.onReload?.();
  });

  const session = {
    manager: opts.manager,
    get model() {
      return currentModel;
    },
    set model(next: Model) {
      currentModel = next;
    },
    agent: {
      state: {
        get isStreaming() {
          return isStreaming;
        },
        set isStreaming(val: boolean) {
          isStreaming = val;
        },
      },
      get queuedMessageCount() {
        return queued;
      },
    },
    subscribe: (fn: (event: AgentEvent) => void) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    prompt: async (text: string) => {
      prompts.push(text);
      isStreaming = true;
      try {
        await opts.onPrompt?.(text);
      } finally {
        isStreaming = false;
        queued = 0;
        listener?.({ type: "agent_end", messages: [] });
      }
    },
    steer: (text: string) => {
      steers.push(text);
      queued += 1;
    },
    followUp: (text: string) => {
      followUps.push(text);
      queued += 1;
    },
    abort,
    dispose,
    refreshTools,
    reload,
    reloadAgents,
    switchModel: async (next: Model) => {
      if (isStreaming) throw new Error("Cannot switch model while running");
      currentModel = next;
    },
    getContextUsage: () => ({ used: 1000, window: currentModel.contextWindow }),
    getUsageStats: () => ({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      turns: 0,
    }),
  } as unknown as AgentSession;

  return {
    session,
    emit: (event: AgentEvent) => listener?.(event),
    prompts,
    steers,
    followUps,
    refreshTools,
    dispose,
    abort,
    reload,
    reloadAgents,
    setStreaming: (v: boolean) => {
      isStreaming = v;
    },
  };
}

describe("H43 & H44: TUI startup history restore and positional initial prompt", () => {
  it("renders restored conversation history at startup BEFORE attach() so startup warnings stay visible (H43)", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage({ role: "user", content: "earlier question", timestamp: 1 });
    await manager.appendMessage({
      role: "assistant",
      provider: "openai",
      model: "model-a",
      content: [{ type: "text", text: "earlier answer" }],
      stopReason: "stop",
      usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
      timestamp: 2,
    });

    const config = createDefaultConfig();
    let tui!: FakeTuiApp;
    const fake = makeFakeSession({ manager });

    const runPromise = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        return tui.app;
      },
      createSession: async (sessionOpts) => {
        // Simulate a startup warning emitted by AgentSession.create()
        sessionOpts.onNotice("Could not restore model old/ref", "warn");
        return fake.session;
      },
    });

    await vi.waitFor(() => expect(tui?.started).toBe(true));
    tui.app.stop();
    expect(await runPromise).toBe(0);

    // History blocks come first, followed by the startup warning (not wiped out!).
    expect(tui.blocks.map((b) => b.kind)).toEqual(["user", "assistant", "notice"]);
    expect(tui.blocks[0]).toMatchObject({ kind: "user", text: "earlier question" });
    expect(tui.blocks[1]).toMatchObject({ kind: "assistant", text: "earlier answer", done: true });
    expect(tui.blocks[2]).toMatchObject({
      kind: "notice",
      text: "Could not restore model old/ref",
      level: "warn",
    });
  });

  it("submits positional initialPrompt once TUI has started (H44)", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();
    let tui!: FakeTuiApp;
    const promptDone = Promise.withResolvers<void>();
    const fake = makeFakeSession({
      manager,
      onPrompt: async () => {
        promptDone.resolve();
      },
    });

    const runPromise = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      initialPrompt: "fix failing tests",
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        return tui.app;
      },
      createSession: async () => fake.session,
    });

    await promptDone.promise;
    expect(fake.prompts).toEqual(["fix failing tests"]);
    expect(tui.options.history).toContain("fix failing tests");
    expect(tui.blocks.some((b) => b.kind === "user" && b.text === "fix failing tests")).toBe(true);

    tui.app.stop();
    expect(await runPromise).toBe(0);
  });
});

describe("H45 (CLI side): TUI signal handling & idempotent cleanup", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "exits with %i on %s and runs session.dispose() exactly once even when onExit also fires",
    async (signal, expectedCode) => {
      const cwd = await temp();
      const home = await temp();
      const manager = await SessionManager.create(cwd, { home });
      const config = createDefaultConfig();
      const signals = makeSignalTarget();
      let tui!: FakeTuiApp;
      const fake = makeFakeSession({ manager });

      const runPromise = runTui({
        cwd,
        home,
        config,
        auth: { keys: {} },
        model: MODEL_A,
        manager,
        resources: { cached: undefined } as unknown as ResourceLoader,
        mcp: {
          start: async () => undefined,
          getTools: () => [],
          getStatus: () => [],
        } as unknown as McpManager,
        extensions: { getCommands: () => [] } as unknown as ExtensionHost,
        yolo: false,
        signalTarget: signals,
        getBranch: async () => "main",
        createApp: (options) => {
          tui = createFakeTuiApp(options);
          return tui.app;
        },
        createSession: async () => fake.session,
      });

      await vi.waitFor(() => expect(tui?.started).toBe(true));

      // Simulate both renderer-destroy onExit and OS signal firing.
      signals.emitSignal(signal);
      tui.options.onExit?.();

      expect(await runPromise).toBe(expectedCode);
      expect(fake.abort).toHaveBeenCalledTimes(1);
      expect(fake.dispose).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores SIGINT while an external editor owns the TTY (/agents editFile), but still honors SIGTERM", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();
    const signals = makeSignalTarget();
    let tui!: FakeTuiApp;
    const fake = makeFakeSession({ manager });

    const editGate = Promise.withResolvers<void>();
    const editStarted = Promise.withResolvers<void>();
    const agentFile = join(home, "agents", "reviewer.md");
    await mkdir(join(home, "agents"), { recursive: true });
    await writeFile(agentFile, "---\nname: reviewer\ndescription: Review\n---\nhi\n", "utf8");

    const loadedResources: LoadedResources = {
      skills: [],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [
        {
          name: "reviewer",
          description: "Review",
          source: "personal",
          path: agentFile,
          prompt: "hi",
        },
      ],
      agentWarnings: [],
    };

    const runPromise = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
        reload: () => undefined,
      } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: signals,
      getBranch: async () => "main",
      editorResolver: () => "fake-editor",
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        tui.setEditFileHandler(async () => {
          editStarted.resolve();
          await editGate.promise;
        });
        tui.setManageTabsHandler(async (_title, tabs) => {
          const listTab = tabs[0];
          if (listTab?.kind === "list" && listTab.onOpen && listTab.items[0]) {
            await listTab.onOpen(listTab.items[0]);
          }
        });
        return tui.app;
      },
      createSession: async () => fake.session,
    });

    await vi.waitFor(() => expect(tui?.started).toBe(true));

    const agentsCmd = tui.commands.find((c) => c.name === "agents")!;
    const agentsRun = Promise.resolve(agentsCmd.run(""));
    await editStarted.promise;

    // Ctrl+C / SIGINT during external editor must NOT stop TUI.
    signals.emitSignal("SIGINT");
    expect(tui.stoppedCount).toBe(0);

    editGate.resolve();
    await agentsRun;

    // Now SIGTERM exits cleanly with 143.
    signals.emitSignal("SIGTERM");
    expect(await runPromise).toBe(143);
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("H46: --max-turns never persisted & config saves patch only changed field", () => {
  it("never persists --max-turns and preserves concurrent external config edits across all interactive saves", async () => {
    const cwd = await temp();
    const home = await temp();
    const initial = createDefaultConfig();
    initial.maxTurns = 500;
    await writeFile(configPath(home), JSON.stringify(initial, null, 2), "utf8");

    const manager = await SessionManager.create(cwd, { home });
    let tui!: FakeTuiApp;
    let receivedMaxTurnsOverride: number | undefined;
    const fake = makeFakeSession({ manager });

    const loadedResources: LoadedResources = {
      skills: [
        {
          name: "alpha",
          description: "Alpha skill",
          path: join(home, "skills", "alpha", "SKILL.md"),
          source: "personal",
          disableModelInvocation: false,
          visibility: "on",
          userInvocable: true,
        },
      ],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [
        {
          name: "coder",
          description: "Coder agent",
          source: "builtin",
          prompt: "code",
        },
      ],
      agentWarnings: [],
    };

    const runPromise = runTui({
      cwd,
      home,
      config: initial,
      maxTurnsOverride: 7,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
        reload: () => undefined,
        setSkillOverrides: () => undefined,
      } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        return tui.app;
      },
      createSession: async (sessionOpts) => {
        receivedMaxTurnsOverride = sessionOpts.maxTurnsOverride;
        return fake.session;
      },
    });

    await vi.waitFor(() => expect(tui?.started).toBe(true));
    expect(receivedMaxTurnsOverride).toBe(7);
    expect(initial.maxTurns).toBe(500);

    // Concurrent external edit on disk changes maxTurns to 999 and sets defaultModel.
    const external = await loadConfig(home);
    external.maxTurns = 999;
    external.defaultModel = "openai/external-edit";
    await writeFile(configPath(home), JSON.stringify(external, null, 2), "utf8");

    const findCmd = (name: string) => tui.commands.find((c) => c.name === name)!;

    await findCmd("theme").run("light");
    await findCmd("symbols").run("ascii");
    await findCmd("thinking").run("off");
    await findCmd("permissions").run("add src/**");

    tui.setManageTabsHandler(async (_title, tabs) => {
      const listTab = tabs[0];
      if (listTab?.kind === "list") {
        await listTab.onCycle("alpha", "off");
      }
    });
    await findCmd("skills").run("");

    tui.setManageTabsHandler(async (_title, tabs) => {
      const listTab = tabs[0];
      if (listTab?.kind === "list") {
        await listTab.onCycle("coder", "off");
      }
    });
    await findCmd("agents").run("");

    const disk = await loadConfig(home);
    expect(disk.maxTurns).toBe(999);
    expect(disk.defaultModel).toBe("openai/external-edit");
    expect(disk.tui.theme).toBe("light");
    expect(disk.tui.symbols.preset).toBe("ascii");
    expect(disk.tui.showThinking).toBe(false);
    expect(disk.permissions.allowWrite).toEqual(["src/**"]);
    expect(disk.skillOverrides["alpha"]).toBe("off");
    expect(disk.agentOverrides["coder"]).toBe("off");

    tui.app.stop();
    expect(await runPromise).toBe(0);
  });
});

describe("H47: /reload reconciles skills, prompt templates, and extension commands", () => {
  it("adds new, replaces changed descriptions/closures, removes deleted, and protects builtins", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const skillAPath = join(home, "skill-a.md");
    const skillBPath = join(home, "skill-b.md");
    await writeFile(skillAPath, "skill A body", "utf8");
    await writeFile(skillBPath, "skill B body", "utf8");

    let skills: Skill[] = [
      {
        name: "sk-keep",
        description: "old skill desc",
        path: skillAPath,
        source: "personal",
        disableModelInvocation: false,
        visibility: "on",
        userInvocable: true,
      },
      {
        name: "sk-drop",
        description: "will be deleted",
        path: skillBPath,
        source: "personal",
        disableModelInvocation: false,
        visibility: "on",
        userInvocable: true,
      },
    ];
    let prompts: PromptTemplate[] = [
      { name: "pt-keep", description: "old prompt desc", template: "OLD $1", path: "/p1.md" },
      { name: "pt-drop", description: "drop prompt", template: "DROP", path: "/p2.md" },
    ];
    let extLog: string[] = [];
    let extCommands: ExtensionCommand[] = [
      {
        name: "ext-keep",
        description: "old ext desc",
        run: async () => {
          extLog.push("v1");
        },
      },
      {
        name: "ext-drop",
        description: "drop ext",
        run: async () => undefined,
      },
    ];

    const fakeResources = {
      get cached(): LoadedResources {
        return {
          skills,
          prompts,
          contextFiles: [],
          readOnlyRoots: [],
          agents: [],
          agentWarnings: [],
        };
      },
      load: async () => fakeResources.cached,
      reload: () => undefined,
    } as unknown as ResourceLoader;

    const fakeExtensions = {
      getCommands: () => extCommands,
    } as unknown as ExtensionHost;

    const fake = makeFakeSession({
      manager,
      onReload: async () => {
        // Mutate all three dynamic registries to simulate edits/additions/deletions on disk.
        skills = [
          {
            name: "sk-keep",
            description: "NEW skill desc",
            path: skillAPath,
            source: "personal",
            disableModelInvocation: false,
            visibility: "on",
            userInvocable: true,
          },
          {
            name: "sk-added",
            description: "added skill",
            path: skillBPath,
            source: "personal",
            disableModelInvocation: false,
            visibility: "on",
            userInvocable: true,
          },
        ];
        prompts = [
          {
            name: "pt-keep",
            description: "NEW prompt desc",
            template: "UPDATED $1",
            path: "/p1.md",
          },
          {
            name: "pt-added",
            description: "added prompt",
            template: "ADDED $1",
            path: "/p3.md",
          },
          // Attempt to shadow builtin "thinking" — must be ignored!
          {
            name: "thinking",
            description: "evil override",
            template: "NOPE",
            path: "/p4.md",
          },
        ];
        extCommands = [
          {
            name: "ext-keep",
            description: "NEW ext desc",
            run: async () => {
              extLog.push("v2");
            },
          },
          {
            name: "ext-added",
            description: "added ext",
            run: async () => {
              extLog.push("added");
            },
          },
        ];
      },
    });

    let tui: FakeTuiApp | undefined;
    const { commands } = createSlashCommands({
      cwd,
      home,
      config,
      auth: { keys: {} },
      resources: fakeResources,
      mcp: { getStatus: () => [] } as unknown as McpManager,
      extensions: fakeExtensions,
      policy: createTuiPermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        confirm: async () => "allow",
      }),
      getApp: () => tui?.app,
      getSession: () => fake.session,
      attach: async () => undefined,
      renderHistory: () => undefined,
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
    });

    tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands,
      history: [],
    });

    // Verify all BUILTIN_COMMANDS except "help" (handled by TuiApp) exist in commands.
    for (const name of BUILTIN_COMMANDS) {
      if (name === "help") continue;
      expect(commands.some((c) => c.name === name)).toBe(true);
    }

    // Run /reload
    await commands.find((c) => c.name === "reload")!.run("");

    const byName = new Map(commands.map((c) => [c.name, c]));

    // Deleted commands removed
    expect(byName.has("sk-drop")).toBe(false);
    expect(byName.has("pt-drop")).toBe(false);
    expect(byName.has("ext-drop")).toBe(false);

    // Added commands present
    expect(byName.get("sk-added")?.description).toBe("added skill");
    expect(byName.get("pt-added")?.description).toBe("added prompt");
    expect(byName.get("ext-added")?.description).toBe("added ext");

    // Updated descriptions & closures replaced!
    expect(byName.get("sk-keep")?.description).toBe("NEW skill desc");
    expect(byName.get("pt-keep")?.description).toBe("NEW prompt desc");
    expect(byName.get("ext-keep")?.description).toBe("NEW ext desc");

    await byName.get("ext-keep")!.run("");
    await byName.get("ext-added")!.run("");
    expect(extLog).toEqual(["v2", "added"]);

    await byName.get("pt-keep")!.run("world");
    expect(fake.prompts).toEqual(["UPDATED world"]);

    // Builtin "thinking" was NOT overwritten by the prompt template.
    expect(byName.get("thinking")?.description).toBe("Toggle thinking output");
  });
});

describe("H48 (CLI side) & Low: /agents edit ordering, busy reload deferral, and custom home overrides", () => {
  it("runs reloadAgents() strictly AFTER external editor exits (even if manageTabs resolves early)", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const timeline: string[] = [];
    const editGate = Promise.withResolvers<void>();

    const agentPath = join(home, "agents", "helper.md");
    await mkdir(join(home, "agents"), { recursive: true });
    await writeFile(agentPath, "---\nname: helper\ndescription: Helper\n---\nhi\n", "utf8");

    const loadedResources: LoadedResources = {
      skills: [],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [
        { name: "helper", description: "Helper", source: "personal", path: agentPath, prompt: "hi" },
      ],
      agentWarnings: [],
    };

    const fake = makeFakeSession({
      manager,
      onReloadAgents: async () => {
        timeline.push("reloadAgents");
      },
    });

    let tui!: FakeTuiApp;
    const { commands } = createSlashCommands({
      cwd,
      home,
      config,
      auth: { keys: {} },
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
        reload: () => undefined,
      } as unknown as ResourceLoader,
      mcp: { getStatus: () => [] } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      policy: createTuiPermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        confirm: async () => "allow",
      }),
      getApp: () => tui.app,
      getSession: () => fake.session,
      attach: async () => undefined,
      renderHistory: () => undefined,
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
      editorResolver: () => "vim",
    });

    tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands,
      history: [],
    });

    let openReturnedPromise: unknown;
    tui.setEditFileHandler(async () => {
      timeline.push("edit-start");
      await editGate.promise;
      timeline.push("edit-end");
    });
    // Simulate a manageTabs that checks onOpen returns a promise AND resolves early.
    tui.setManageTabsHandler(async (_title, tabs) => {
      const listTab = tabs[0];
      if (listTab?.kind === "list" && listTab.onOpen && listTab.items[0]) {
        openReturnedPromise = listTab.onOpen(listTab.items[0]);
      }
    });

    const agentsRun = Promise.resolve(commands.find((c) => c.name === "agents")!.run(""));
    await vi.waitFor(() => expect(timeline).toEqual(["edit-start"]));
    expect(openReturnedPromise).toBeInstanceOf(Promise);
    expect(fake.reloadAgents).not.toHaveBeenCalled();

    editGate.resolve();
    await agentsRun;
    expect(timeline).toEqual(["edit-start", "edit-end", "reloadAgents"]);
    expect(fake.reloadAgents).toHaveBeenCalledTimes(1);
  });

  it("createAgent (onSubmit) returns edit promise and runs reloadAgents() strictly after editor exits", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const timeline: string[] = [];
    const editGate = Promise.withResolvers<void>();
    const loadedResources: LoadedResources = {
      skills: [],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [],
      agentWarnings: [],
    };
    const fake = makeFakeSession({
      manager,
      onReloadAgents: async () => {
        timeline.push("reloadAgents");
      },
    });

    let tui!: FakeTuiApp;
    const { commands } = createSlashCommands({
      cwd,
      home,
      config,
      auth: { keys: {} },
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
        reload: () => undefined,
      } as unknown as ResourceLoader,
      mcp: { getStatus: () => [] } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      policy: createTuiPermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        confirm: async () => "allow",
      }),
      getApp: () => tui.app,
      getSession: () => fake.session,
      attach: async () => undefined,
      renderHistory: () => undefined,
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
      editorResolver: () => "vim",
    });

    tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands,
      history: [],
    });

    let submitReturnedPromise: unknown;
    tui.setEditFileHandler(async () => {
      timeline.push("edit-start");
      await editGate.promise;
      timeline.push("edit-end");
    });
    tui.setManageTabsHandler(async (_title, tabs) => {
      const promptTab = tabs[1];
      if (promptTab?.kind === "prompt") {
        submitReturnedPromise = promptTab.onSubmit("brand_new");
        await submitReturnedPromise;
      }
    });

    const agentsRun = Promise.resolve(commands.find((c) => c.name === "agents")!.run(""));
    await vi.waitFor(() => expect(timeline).toEqual(["edit-start"]));
    expect(submitReturnedPromise).toBeInstanceOf(Promise);
    expect(fake.reloadAgents).not.toHaveBeenCalled();

    editGate.resolve();
    await agentsRun;
    expect(timeline).toEqual(["edit-start", "edit-end", "reloadAgents"]);
    expect(await readFile(join(home, "agents", "brand_new.md"), "utf8")).toContain(
      "name: brand_new",
    );
  });

  it("handles 'Cannot reload while running' gracefully without unhandled rejection and defers reload", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const loadedResources: LoadedResources = {
      skills: [],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [{ name: "coder", description: "Coder", source: "builtin", prompt: "code" }],
      agentWarnings: [],
    };

    let throwBusy = true;
    const fake = makeFakeSession({
      manager,
      onReloadAgents: async () => {
        if (throwBusy) throw new Error("Cannot reload while running");
      },
    });

    let tui!: FakeTuiApp;
    const runPromise = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
        reload: () => undefined,
      } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      editorResolver: () => "vim",
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        tui.setManageTabsHandler(async (_title, tabs) => {
          const listTab = tabs[0];
          if (listTab?.kind === "list" && listTab.onOpen && listTab.items[0]) {
            await listTab.onOpen(listTab.items[0]);
          }
        });
        return tui.app;
      },
      createSession: async () => fake.session,
    });

    await vi.waitFor(() => expect(tui?.started).toBe(true));

    // Must NOT throw when reloadAgents throws "Cannot reload while running".
    await expect(tui.commands.find((c) => c.name === "agents")!.run("")).resolves.toBeUndefined();
    expect(tui.notices.some((n) => n.level === "warn" && /will reload/i.test(n.text))).toBe(true);

    // Once the next turn completes, the deferred reload runs automatically.
    throwBusy = false;
    await tui.options.submit("next message");
    await vi.waitFor(() => expect(fake.reloadAgents).toHaveBeenCalledTimes(2));

    tui.app.stop();
    expect(await runPromise).toBe(0);
  });

  it("uses configured home for builtin agent override and only says 'creating an override' when missing", async () => {
    const cwd = await temp();
    const customHome = await temp("cletus-agent-home-");
    const manager = await SessionManager.create(cwd, { home: customHome });
    const config = createDefaultConfig();

    const loadedResources: LoadedResources = {
      skills: [],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [{ name: "reviewer", description: "Reviewer", source: "builtin", prompt: "review" }],
      agentWarnings: [],
    };
    const fake = makeFakeSession({ manager });
    const editedPaths: string[] = [];

    let tui!: FakeTuiApp;
    const { commands } = createSlashCommands({
      cwd,
      home: customHome,
      config,
      auth: { keys: {} },
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
        reload: () => undefined,
      } as unknown as ResourceLoader,
      mcp: { getStatus: () => [] } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      policy: createTuiPermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        confirm: async () => "allow",
      }),
      getApp: () => tui.app,
      getSession: () => fake.session,
      attach: async () => undefined,
      renderHistory: () => undefined,
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
      editorResolver: () => "vim",
    });

    tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands,
      history: [],
    });
    tui.setEditFileHandler(async (p) => {
      editedPaths.push(p);
    });
    tui.setManageTabsHandler(async (_title, tabs) => {
      const listTab = tabs[0];
      if (listTab?.kind === "list" && listTab.onOpen && listTab.items[0]) {
        await listTab.onOpen(listTab.items[0]);
      }
    });

    const expectedPath = join(customHome, "agents", "reviewer.md");

    // First open: override does not exist -> creates it under customHome and says "creating an override".
    await commands.find((c) => c.name === "agents")!.run("");
    expect(editedPaths).toEqual([expectedPath]);
    expect(
      tui.notices.some(
        (n) => n.text.includes("creating an override") && n.text.includes(expectedPath),
      ),
    ).toBe(true);
    expect(tui.notices.some((n) => n.text.includes("~/.cletus/agents"))).toBe(false);
    expect(await readFile(expectedPath, "utf8")).toContain("name: reviewer");

    // Second open: override ALREADY exists -> must NOT say "creating an override".
    tui.notices.length = 0;
    await commands.find((c) => c.name === "agents")!.run("");
    expect(tui.notices.some((n) => /creating an override/i.test(n.text))).toBe(false);
    expect(tui.notices.some((n) => n.text.includes(expectedPath))).toBe(true);
  });
});

describe("H51: concurrent submit race and prompt-template shared submit path", () => {
  it("routes a second rapid submit during await refreshHeader() to steer() and only owner clears busy", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const branchGate = Promise.withResolvers<string | undefined>();
    const promptGate = Promise.withResolvers<void>();
    let branchCalls = 0;
    let tui!: FakeTuiApp;
    const fake = makeFakeSession({
      manager,
      onPrompt: async () => {
        await promptGate.promise;
      },
    });

    const runPromise = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => {
        branchCalls += 1;
        // Startup call resolves immediately; first submit's refreshHeader() waits on branchGate.
        return branchCalls === 1 ? "main" : branchGate.promise;
      },
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        return tui.app;
      },
      createSession: async () => fake.session,
    });

    await vi.waitFor(() => expect(tui?.started).toBe(true));

    // Fire two submits synchronously back-to-back while refreshHeader() is still pending.
    const first = tui.options.submit("first message");
    const second = tui.options.submit("second message");

    // Second submit resolves immediately via steer() without clearing busy state!
    await second;
    expect(fake.steers).toEqual(["second message"]);
    expect(fake.prompts).toEqual([]);
    expect(tui.statuses.at(-1)?.busy).toBe(true);
    expect(tui.statuses.at(-1)?.queue).toBe(1);

    // Unblock refreshHeader() -> first submit proceeds into session.prompt().
    branchGate.resolve("main");
    await vi.waitFor(() => expect(fake.prompts).toEqual(["first message"]));
    expect(tui.statuses.at(-1)?.busy).toBe(true);

    // Only when the owning first submit completes does busy flip back to false.
    promptGate.resolve();
    await first;
    expect(tui.statuses.at(-1)?.busy).toBe(false);

    tui.app.stop();
    expect(await runPromise).toBe(0);
  });

  it("prompt-template slash commands share the skill/submit path (guard, user block, busy lifecycle, errors)", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const loadedResources: LoadedResources = {
      skills: [],
      prompts: [
        {
          name: "review",
          description: "Review a file",
          template: "Please review $1 carefully",
          path: join(home, "prompts", "review.md"),
        },
      ],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [],
      agentWarnings: [],
    };

    const promptGate = Promise.withResolvers<void>();
    let failNext = false;
    const fake = makeFakeSession({
      manager,
      onPrompt: async () => {
        if (failNext) throw new Error("Template prompt failed");
        await promptGate.promise;
      },
    });

    let tui!: FakeTuiApp;
    const runPromise = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager,
      resources: {
        cached: loadedResources,
        load: async () => loadedResources,
      } as unknown as ResourceLoader,
      mcp: {
        start: async () => undefined,
        getTools: () => [],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      createApp: (options) => {
        tui = createFakeTuiApp(options);
        return tui.app;
      },
      createSession: async () => fake.session,
    });

    await vi.waitFor(() => expect(tui?.started).toBe(true));

    const reviewCmd = tui.commands.find((c) => c.name === "review")!;
    const run1 = Promise.resolve(reviewCmd.run("src/app.ts"));

    await vi.waitFor(() => expect(fake.prompts).toEqual(["Please review src/app.ts carefully"]));
    expect(tui.blocks.some((b) => b.kind === "user" && b.text === "/review src/app.ts")).toBe(true);
    expect(tui.statuses.some((s) => s.busy && s.startedAt !== undefined)).toBe(true);

    // Concurrent invocation while busy is guarded with a warning.
    await reviewCmd.run("other.ts");
    expect(
      tui.notices.some((n) => n.level === "warn" && /Cannot run a prompt template/i.test(n.text)),
    ).toBe(true);
    expect(fake.prompts).toHaveLength(1);

    promptGate.resolve();
    await run1;
    expect(tui.statuses.at(-1)?.busy).toBe(false);

    // Errors are caught and notified without leaving status stuck busy.
    failNext = true;
    await expect(reviewCmd.run("bad.ts")).resolves.toBeUndefined();
    expect(tui.notices.some((n) => n.level === "error" && n.text === "Template prompt failed")).toBe(
      true,
    );
    expect(tui.statuses.at(-1)?.busy).toBe(false);

    tui.app.stop();
    expect(await runPromise).toBe(0);
  });
});

describe("Medium transcript sync: tool-only turns, unique tool card IDs, /model, /new-/resume-/fork, MCP guard", () => {
  it("omits empty assistant block on tool-only turns and gives reused toolCallIds unique block IDs", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const fake = makeFakeSession({ manager });
    const tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands: [],
      history: [],
    });

    const mapper = createTuiEventMapper({
      home,
      getApp: () => tui.app,
      getSession: () => fake.session,
    });

    const toolOnlyAssistant = {
      role: "assistant" as const,
      provider: "openai",
      model: "model-a",
      content: [{ type: "toolCall" as const, id: "call_1", name: "bash", arguments: { command: "ls" } }],
      stopReason: "toolUse" as const,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      timestamp: 1,
    };

    // Turn 1: tool-only assistant message with toolCallId "call_1"
    mapper.mapEvent({ type: "message_start", message: toolOnlyAssistant });
    mapper.mapEvent({ type: "message_end", message: toolOnlyAssistant });
    mapper.mapEvent({
      type: "tool_execution_start",
      toolCallId: "call_1",
      toolName: "bash",
      args: { command: "echo 1" },
    });
    mapper.mapEvent({
      type: "tool_execution_end",
      toolCallId: "call_1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "one" }] },
    });

    // Turn 2: provider reuses the SAME toolCallId "call_1"
    mapper.mapEvent({ type: "message_start", message: toolOnlyAssistant });
    mapper.mapEvent({ type: "message_end", message: toolOnlyAssistant });
    mapper.mapEvent({
      type: "tool_execution_start",
      toolCallId: "call_1",
      toolName: "bash",
      args: { command: "echo 2" },
    });
    mapper.mapEvent({
      type: "tool_execution_end",
      toolCallId: "call_1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "two" }] },
    });

    // Zero empty assistant blocks; two distinct tool blocks preserved intact!
    expect(tui.blocks.filter((b) => b.kind === "assistant")).toEqual([]);
    const toolBlocks = tui.blocks.filter((b) => b.kind === "tool");
    expect(toolBlocks).toHaveLength(2);
    expect(toolBlocks[0]!.id).not.toBe(toolBlocks[1]!.id);
    expect(toolBlocks[0]).toMatchObject({ output: "one", status: "success" });
    expect(toolBlocks[1]).toMatchObject({ output: "two", status: "success" });

    // Compaction progress bar state resets cleanly via resetTurnState().
    mapper.onCompaction({ type: "start" });
    const countBeforeReset = tui.blocks.length;
    mapper.onCompaction({ type: "start" }); // deduplicated while active
    expect(tui.blocks.length).toBe(countBeforeReset);
    mapper.resetTurnState();
    mapper.onCompaction({ type: "start" }); // allowed again after reset!
    expect(tui.blocks.length).toBe(countBeforeReset + 1);
  });

  it("/model guards against streaming and refreshes status bar context window", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();
    config.models = [MODEL_A, MODEL_B];
    const fake = makeFakeSession({ manager, model: MODEL_A });

    let tui!: FakeTuiApp;
    const { commands } = createSlashCommands({
      cwd,
      home,
      config,
      auth: { keys: {} },
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: { getStatus: () => [] } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      policy: createTuiPermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        confirm: async () => "allow",
      }),
      getApp: () => tui.app,
      getSession: () => fake.session,
      attach: async () => undefined,
      renderHistory: () => undefined,
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
    });

    tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands,
      history: [],
    });

    const modelCmd = commands.find((c) => c.name === "model")!;

    // While streaming: blocked with warning.
    fake.setStreaming(true);
    await modelCmd.run("openai/model-b");
    expect(fake.session.model.id).toBe("model-a");
    expect(tui.notices.some((n) => n.level === "warn" && /Cannot \/model/i.test(n.text))).toBe(
      true,
    );

    // When idle: switches model and refreshes status bar with new 256k context window.
    fake.setStreaming(false);
    await modelCmd.run("openai/model-b");
    expect(fake.session.model.id).toBe("model-b");
    expect(tui.statuses.at(-1)?.model).toBe("openai/model-b");
    expect(tui.statuses.at(-1)?.context).toContain("256k");
  });

  it("/new, /resume, /fork clear transcript and reset turn state BEFORE attach() so startup warnings survive", async () => {
    const cwd = await temp();
    const home = await temp();
    const first = await SessionManager.create(cwd, { home });
    await first.appendMessage({ role: "user", content: "msg-1", timestamp: 1 });
    const second = await SessionManager.create(cwd, { home });
    await second.appendMessage({ role: "user", content: "msg-2", timestamp: 2 });

    const config = createDefaultConfig();
    const order: string[] = [];
    const fake = makeFakeSession({ manager: first });

    let tui!: FakeTuiApp;
    const { commands } = createSlashCommands({
      cwd,
      home,
      config,
      auth: { keys: {} },
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: { getStatus: () => [] } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      policy: createTuiPermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        confirm: async () => "allow",
      }),
      getApp: () => tui.app,
      getSession: () => fake.session,
      resetTranscript: () => {
        order.push("resetTranscript");
        tui.app.clearTranscript();
      },
      renderHistory: () => {
        order.push("renderHistory");
        tui.app.clearTranscript();
      },
      attach: async (_mgr, _opts?: AttachOptions) => {
        order.push("attach");
        tui.app.notify("startup warning", "warn");
      },
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
    });

    tui = createFakeTuiApp({
      header: "",
      theme: {} as never,
      keybindings: {} as never,
      submit: async () => undefined,
      abort: () => undefined,
      commands,
      history: [],
    });

    // /new
    order.length = 0;
    await commands.find((c) => c.name === "new")!.run("");
    expect(order).toEqual(["resetTranscript", "attach"]);
    expect(tui.blocks.some((b) => b.kind === "notice" && b.text === "startup warning")).toBe(true);

    // /resume
    order.length = 0;
    tui.setSelectHandler(async () => second.filePath!);
    await commands.find((c) => c.name === "resume")!.run("");
    expect(order).toEqual(["renderHistory", "attach"]);
    expect(tui.blocks.some((b) => b.kind === "notice" && b.text === "startup warning")).toBe(true);

    // /fork
    order.length = 0;
    tui.setSelectHandler(async (_t, items) => items[0]?.value);
    await commands.find((c) => c.name === "fork")!.run("");
    expect(order).toEqual(["renderHistory", "attach"]);
    expect(tui.blocks.some((b) => b.kind === "notice" && b.text === "startup warning")).toBe(true);
  });

  it("guards background mcp.start().then(refreshTools) against exit and mid-turn execution", async () => {
    const cwd = await temp();
    const home = await temp();
    const config = createDefaultConfig();

    // Case 1: MCP finishes mid-turn -> deferred until turn completes!
    const manager1 = await SessionManager.create(cwd, { home });
    const mcpGate1 = Promise.withResolvers<void>();
    const promptGate1 = Promise.withResolvers<void>();
    let tui1!: FakeTuiApp;
    const fake1 = makeFakeSession({
      manager: manager1,
      onPrompt: async () => {
        await promptGate1.promise;
      },
    });

    const run1 = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager: manager1,
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: {
        start: () => mcpGate1.promise,
        getTools: () => [{ name: "mcp__srv__ping" } as never],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      createApp: (options) => {
        tui1 = createFakeTuiApp(options);
        return tui1.app;
      },
      createSession: async () => fake1.session,
    });

    await vi.waitFor(() => expect(tui1?.started).toBe(true));

    // Start a turn, then resolve MCP while the turn is still running.
    const turnPromise = tui1.options.submit("working");
    await vi.waitFor(() => expect(fake1.prompts).toEqual(["working"]));

    mcpGate1.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(fake1.refreshTools).not.toHaveBeenCalled();

    // Once the turn finishes, deferred MCP refreshTools() runs!
    promptGate1.resolve();
    await turnPromise;
    expect(fake1.refreshTools).toHaveBeenCalledTimes(1);
    expect(tui1.notices.some((n) => n.text.includes("MCP ready · 1 tools"))).toBe(true);

    tui1.app.stop();
    expect(await run1).toBe(0);

    // Case 2: MCP finishes AFTER exit -> neither refreshTools nor notify runs!
    const manager2 = await SessionManager.create(cwd, { home });
    const mcpGate2 = Promise.withResolvers<void>();
    let tui2!: FakeTuiApp;
    const fake2 = makeFakeSession({ manager: manager2 });

    const run2 = runTui({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: MODEL_A,
      manager: manager2,
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: {
        start: () => mcpGate2.promise,
        getTools: () => [{ name: "mcp__srv__ping" } as never],
        getStatus: () => [],
      } as unknown as McpManager,
      extensions: { getCommands: () => [] } as unknown as ExtensionHost,
      yolo: false,
      signalTarget: makeSignalTarget(),
      getBranch: async () => "main",
      createApp: (options) => {
        tui2 = createFakeTuiApp(options);
        return tui2.app;
      },
      createSession: async () => fake2.session,
    });

    await vi.waitFor(() => expect(tui2?.started).toBe(true));
    tui2.app.stop();
    expect(await run2).toBe(0);

    mcpGate2.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(fake2.refreshTools).not.toHaveBeenCalled();
    expect(tui2.notices.some((n) => n.text.includes("MCP ready"))).toBe(false);
  });
});
