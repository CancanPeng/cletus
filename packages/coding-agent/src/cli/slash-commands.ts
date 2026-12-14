import { readFile } from "node:fs/promises";
import type { SlashCommand, TuiApp as TuiAppType } from "@cletus/tui";
import {
  resolveModel,
  type AuthStore,
  type CletusConfig,
} from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { ExtensionCommand } from "../extensions/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { PermissionPolicy } from "../permissions/policy.js";
import type { PromptTemplate, ResourceLoader } from "../resources/index.js";
import { expandTemplate } from "../resources/prompts.js";
import { runFork } from "../session/fork.js";
import { sessionLabel } from "../session/label.js";
import { SessionManager } from "../session/manager.js";
import type { AgentSession } from "../session/session.js";
import { contextReport } from "../session/usage.js";
import { BUILTIN_COMMANDS } from "./args.js";
import { contextLabel, patchConfigFile } from "./helpers.js";
import { createAgentsCommand, createSkillsCommand } from "./managers.js";

export type AttachOptions = {
  /** Restore startup YOLO mode (`--yolo` or off), as documented for `/new` and `/resume`. */
  restoreStartupYolo?: boolean;
};

export type SlashPromptHelpers = {
  appendUserBlock: (text: string) => void;
  setBusyActivity: (activity: string) => void;
  submitText: (prompt: string) => Promise<void>;
};

export type SlashPromptRequest = {
  busyMessage: string;
  run: (helpers: SlashPromptHelpers) => Promise<void>;
};

export type SlashCommandContext = {
  cwd: string;
  home: string;
  config: CletusConfig;
  auth: AuthStore;
  resources: ResourceLoader;
  mcp: McpManager;
  extensions: ExtensionHost;
  policy: PermissionPolicy;
  getApp: () => TuiAppType | undefined;
  getSession: () => AgentSession | undefined;
  attach: (manager: SessionManager, options?: AttachOptions) => Promise<void>;
  renderHistory: (manager: SessionManager) => void;
  resetTranscript?: () => void;
  refreshHeader: () => Promise<void>;
  updateTheme: () => Promise<void>;
  getLastDuration: () => string | undefined;
  startConversation: () => number;
  isBusy?: () => boolean;
  runSlashPrompt?: (request: SlashPromptRequest) => Promise<void>;
  deferAgentReload?: () => void;
  runExternalEdit?: (edit: () => Promise<void>) => Promise<void>;
  editorResolver?: (env: NodeJS.ProcessEnv) => string | undefined;
};

export function createSlashCommands(ctx: SlashCommandContext): {
  commands: SlashCommand[];
  syncDynamicCommands: () => void;
  syncSkillCommands: () => void;
} {
  let syncDynamicCommands = (): void => {};
  let fallbackSubmitting = false;
  let fallbackBlockCounter = 0;

  const isBusy = (): boolean =>
    ctx.isBusy
      ? ctx.isBusy()
      : fallbackSubmitting || ctx.getSession()?.agent.state.isStreaming === true;

  const resetTranscript = (): void => {
    if (ctx.resetTranscript) ctx.resetTranscript();
    else ctx.getApp()?.clearTranscript();
  };

  const runSlashPrompt = async (request: SlashPromptRequest): Promise<void> => {
    if (ctx.runSlashPrompt) {
      await ctx.runSlashPrompt(request);
      return;
    }
    const app = ctx.getApp();
    const session = ctx.getSession();
    if (!session) return;
    if (isBusy()) {
      app?.notify(request.busyMessage, "warn");
      return;
    }
    fallbackSubmitting = true;
    let enteredBusy = false;
    let startedAt: number | undefined;
    try {
      await request.run({
        appendUserBlock: (text) => {
          app?.appendBlock({
            id: `slash-${Date.now()}-${fallbackBlockCounter++}`,
            kind: "user",
            text,
          });
        },
        setBusyActivity: (activity) => {
          if (!enteredBusy) {
            enteredBusy = true;
            startedAt = ctx.startConversation();
          }
          app?.setStatus({
            busy: true,
            model: session.model.ref ?? session.model.id,
            tokens: "",
            queue: session.agent.queuedMessageCount,
            activity,
            context: contextLabel(session),
            ...(startedAt !== undefined ? { startedAt } : {}),
          });
        },
        submitText: async (prompt) => {
          await ctx.refreshHeader();
          await session.prompt(prompt);
        },
      });
    } catch (error) {
      app?.notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      fallbackSubmitting = false;
      if (enteredBusy) {
        const lastDuration = ctx.getLastDuration();
        app?.setStatus({
          busy: false,
          model: session.model.ref ?? session.model.id,
          tokens: "",
          queue: session.agent.queuedMessageCount,
          context: contextLabel(session),
          ...(lastDuration ? { duration: lastDuration } : {}),
        });
      }
    }
  };

  const managerCtx = {
    home: ctx.home,
    config: ctx.config,
    resources: ctx.resources,
    getApp: ctx.getApp,
    getSession: ctx.getSession,
    syncSkillCommands: () => syncDynamicCommands(),
    isBusy,
    ...(ctx.deferAgentReload ? { deferAgentReload: ctx.deferAgentReload } : {}),
    ...(ctx.runExternalEdit ? { runExternalEdit: ctx.runExternalEdit } : {}),
    ...(ctx.editorResolver ? { editorResolver: ctx.editorResolver } : {}),
  };

  const commands: SlashCommand[] = [
    {
      name: "quit",
      description: "Exit cletus",
      run: () => {
        ctx.getSession()?.abort();
        ctx.getApp()?.stop();
      },
    },
    {
      name: "new",
      description: "Start a new session",
      run: async () => {
        const app = ctx.getApp();
        if (isBusy()) {
          app?.notify("Cannot /new while running", "warn");
          return;
        }
        const manager = await SessionManager.create(ctx.cwd, { home: ctx.home });
        // Clear transcript & turn state BEFORE attach() so startup warnings aren't erased.
        resetTranscript();
        await ctx.attach(manager, { restoreStartupYolo: true });
        app?.notify(`New session ${manager.sessionId.slice(0, 8)}`);
      },
    },
    {
      name: "resume",
      description: "Resume a session",
      run: async () => {
        const app = ctx.getApp();
        const session = ctx.getSession();
        if (isBusy()) {
          app?.notify("Cannot /resume while running", "warn");
          return;
        }
        const infos = await SessionManager.list(ctx.cwd, {
          home: ctx.home,
          limit: Number.MAX_SAFE_INTEGER,
        });
        if (infos.length === 0) {
          app?.notify("No sessions to resume", "warn");
          return;
        }
        const current = session?.manager.filePath;
        const choice = await app?.select(
          "Resume session",
          infos.map((info) => ({
            label: sessionLabel(info, info.filePath === current),
            value: info.filePath,
          })),
        );
        if (!choice) return;
        if (isBusy()) {
          app?.notify("Cannot /resume while running", "warn");
          return;
        }
        if (choice === session?.manager.filePath) {
          app?.notify("Already in this session");
          return;
        }
        const manager = await SessionManager.open(choice);
        // Render history (clears transcript + resets turn state) BEFORE attach()
        // so warnings emitted by AgentSession.create() appear after history.
        ctx.renderHistory(manager);
        await ctx.attach(manager, { restoreStartupYolo: true });
        app?.notify(`Resumed ${manager.sessionId.slice(0, 8)}`);
      },
    },
    {
      name: "fork",
      description: "Fork the conversation at a message",
      run: async () => {
        const app = ctx.getApp();
        const session = ctx.getSession();
        if (!session) return;
        const outcome = await runFork({
          manager: session.manager,
          isStreaming: isBusy(),
          select: async (title, items) => app?.select(title, items),
        });
        if (outcome.status === "busy") {
          app?.notify("Cannot /fork while running", "warn");
          return;
        }
        if (outcome.status === "cancelled") return;
        if (isBusy()) {
          app?.notify("Cannot /fork while running", "warn");
          return;
        }
        // Clear transcript + replay forked history BEFORE attach() so startup warnings stay visible.
        ctx.renderHistory(outcome.manager);
        // Preserve current policy.yolo on /fork so an explicit /yolo off is never undone.
        await ctx.attach(outcome.manager);
        app?.notify(`Forked into ${outcome.manager.sessionId.slice(0, 8)}`);
      },
    },
    {
      name: "compact",
      description: "Compact the conversation",
      run: async (args) => {
        const app = ctx.getApp();
        const session = ctx.getSession();
        if (!session) return;
        if (isBusy()) {
          app?.notify("Cannot /compact while running", "warn");
          return;
        }
        const compacted = await session.compact(args || undefined);
        if (compacted) {
          const lastDuration = ctx.getLastDuration();
          // Manual compaction emits no agent event, so the status bar would
          // keep showing the pre-compaction token count until the next turn.
          app?.setStatus({
            busy: false,
            model: session.model.ref ?? session.model.id,
            tokens: "",
            queue: session.agent.queuedMessageCount,
            context: contextLabel(session),
            ...(lastDuration ? { duration: lastDuration } : {}),
          });
          app?.notify("Compaction complete");
        }
      },
    },
    {
      name: "context",
      description: "Show context usage and cache hit stats",
      run: () => {
        const session = ctx.getSession();
        if (!session) return;
        ctx.getApp()?.notify(contextReport(session.getContextUsage(), session.getUsageStats()));
      },
    },
    {
      name: "model",
      description: "Switch model",
      run: async (args) => {
        const app = ctx.getApp();
        const session = ctx.getSession();
        if (!session) return;
        if (isBusy()) {
          app?.notify("Cannot /model while running", "warn");
          return;
        }
        let targetRef = args.trim();
        if (!targetRef) {
          const choice = await app?.select(
            "Select model",
            ctx.config.models.map((model) => ({
              label: model.ref ?? `${model.provider}/${model.id}`,
              value: model.ref ?? `${model.provider}/${model.id}`,
            })),
          );
          if (!choice) return;
          if (isBusy()) {
            app?.notify("Cannot /model while running", "warn");
            return;
          }
          targetRef = choice;
        }
        const model = resolveModel(ctx.config, ctx.auth, targetRef);
        await session.switchModel(model);
        await ctx.refreshHeader();
        const lastDuration = ctx.getLastDuration();
        app?.setStatus({
          busy: false,
          model: session.model.ref ?? session.model.id,
          tokens: "",
          queue: session.agent.queuedMessageCount,
          context: contextLabel(session),
          ...(lastDuration ? { duration: lastDuration } : {}),
        });
      },
    },
    {
      name: "theme",
      description: "Switch theme",
      run: async (args) => {
        const app = ctx.getApp();
        const names = ["dark", "light", "tokyo-night"] as const;
        const current = ctx.config.tui.theme;
        const next = args
          ? names.find((name) => name === args)
          : names[(names.indexOf(current) + 1) % names.length];
        if (!next) {
          app?.notify(`Unknown theme: ${args}`, "warn");
          return;
        }
        ctx.config.tui.theme = next;
        await ctx.updateTheme();
        await patchConfigFile(ctx.home, (disk) => {
          disk.tui.theme = next;
        });
      },
    },
    {
      name: "symbols",
      description: "Switch symbol preset (unicode, nerd, ascii)",
      run: async (args) => {
        const app = ctx.getApp();
        const presets = ["unicode", "nerd", "ascii"] as const;
        const current = ctx.config.tui.symbols.preset;
        const next = args
          ? presets.find((preset) => preset === args)
          : presets[(presets.indexOf(current) + 1) % presets.length];
        if (!next) {
          app?.notify(`Unknown symbol preset: ${args}`, "warn");
          return;
        }
        ctx.config.tui.symbols.preset = next;
        await ctx.updateTheme();
        await patchConfigFile(ctx.home, (disk) => {
          disk.tui.symbols.preset = next;
        });
        app?.notify(`Symbols: ${next}`);
      },
    },
    {
      name: "keys",
      description: "Show keybindings",
      run: () => {
        const app = ctx.getApp();
        if (!app) return;
        const lines = app
          .getKeybindings()
          .list()
          .map((binding) => `${binding.action}: ${binding.keys.join(", ")}`)
          .join("\n");
        app.notify(lines);
      },
    },
    createSkillsCommand(managerCtx),
    createAgentsCommand(managerCtx),
    {
      name: "permissions",
      description: "Manage persistent write allowlist",
      run: async (args) => {
        const app = ctx.getApp();
        const body = args.trim();
        const space = body.indexOf(" ");
        const action = space < 0 ? body || "list" : body.slice(0, space);
        const rule = space < 0 ? "" : body.slice(space + 1).trim();
        const rules = ctx.config.permissions.allowWrite;
        if (action === "list") {
          app?.notify(
            rules.length === 0
              ? "No persistent write rules"
              : `Persistent write rules:\n${rules.map((item) => `  ${item}`).join("\n")}`,
          );
          return;
        }
        let updatedRules: string[];
        if (action === "add") {
          if (!rule) {
            app?.notify("Usage: /permissions add <glob>", "warn");
            return;
          }
          if (rules.includes(rule)) {
            app?.notify(`Already allowed: ${rule}`);
            return;
          }
          const updated = await patchConfigFile(ctx.home, (disk) => {
            if (!disk.permissions.allowWrite.includes(rule)) {
              disk.permissions.allowWrite.push(rule);
            }
          });
          updatedRules = updated.permissions.allowWrite;
        } else if (action === "remove") {
          if (!rule) {
            app?.notify("Usage: /permissions remove <glob>", "warn");
            return;
          }
          if (!rules.includes(rule)) {
            app?.notify(`Rule not found: ${rule}`, "warn");
            return;
          }
          const updated = await patchConfigFile(ctx.home, (disk) => {
            const index = disk.permissions.allowWrite.indexOf(rule);
            if (index >= 0) disk.permissions.allowWrite.splice(index, 1);
          });
          updatedRules = updated.permissions.allowWrite;
        } else if (action === "reset") {
          const updated = await patchConfigFile(ctx.home, (disk) => {
            disk.permissions.allowWrite = [];
          });
          updatedRules = updated.permissions.allowWrite;
        } else {
          app?.notify("Usage: /permissions list|add|remove|reset", "warn");
          return;
        }
        ctx.config.permissions.allowWrite = updatedRules;
        ctx.policy.setAllowWrite(updatedRules);
        app?.notify(
          action === "add"
            ? `Allowed writes: ${rule}${ctx.policy.yolo ? " (yolo is enabled)" : ""}`
            : action === "remove"
              ? `Removed write rule: ${rule}`
              : "Reset persistent write rules",
        );
      },
    },
    {
      name: "yolo",
      description: "Toggle YOLO mode for this session",
      run: (args) => {
        const app = ctx.getApp();
        const value = args.trim().toLowerCase();
        if (value && !["on", "off", "true", "false", "1", "0", "yes", "no"].includes(value)) {
          app?.notify("Usage: /yolo [on|off]", "warn");
          return;
        }
        const enabled = value
          ? ["on", "true", "1", "yes"].includes(value)
          : !ctx.policy.yolo;
        ctx.policy.setYolo(enabled);
        app?.setYolo(enabled);
        app?.notify(
          enabled
            ? "YOLO enabled: write and command confirmations are bypassed"
            : "YOLO disabled: confirmations restored",
          enabled ? "warn" : "info",
        );
      },
    },
    {
      name: "thinking",
      description: "Toggle thinking output",
      run: async (args) => {
        const app = ctx.getApp();
        const value = args.trim().toLowerCase();
        if (value && !["on", "off", "true", "false", "1", "0", "yes", "no"].includes(value)) {
          app?.notify("Usage: /thinking [on|off]", "warn");
          return;
        }
        const enabled = value
          ? ["on", "true", "1", "yes"].includes(value)
          : !ctx.config.tui.showThinking;
        ctx.config.tui.showThinking = enabled;
        app?.setShowThinking(enabled);
        await patchConfigFile(ctx.home, (disk) => {
          disk.tui.showThinking = enabled;
        });
        app?.notify(enabled ? "Thinking output: on" : "Thinking output: off");
      },
    },
    {
      name: "verbose",
      description: "Show full tool output",
      run: (args) => {
        const app = ctx.getApp();
        const value = args.trim().toLowerCase();
        if (value && !["on", "off", "true", "false", "1", "0", "yes", "no"].includes(value)) {
          app?.notify("Usage: /verbose [on|off]", "warn");
          return;
        }
        const enabled = value
          ? ["on", "true", "1", "yes"].includes(value)
          : !(app?.isVerbose() ?? false);
        app?.setVerbose(enabled);
        app?.notify(
          enabled ? "Tool output: verbose" : "Tool output: preview",
        );
      },
    },
    {
      name: "mcp",
      description: "Show MCP server status",
      run: () => {
        const status = ctx.mcp.getStatus();
        ctx.getApp()?.notify(
          status.length === 0
            ? "No MCP servers"
            : status
                .map((server) => `${server.name}: ${server.connected ? `${server.toolCount} tools` : server.error ?? "disconnected"}`)
                .join("\n"),
        );
      },
    },
    {
      name: "reload",
      description: "Reload resources, MCP, and extensions",
      run: async () => {
        const app = ctx.getApp();
        const session = ctx.getSession();
        if (!session) return;
        if (isBusy()) {
          app?.notify("Cannot /reload while running", "warn");
          return;
        }
        await session.reload();
        await ctx.resources.load();
        syncDynamicCommands();
        app?.notify("Reloaded");
      },
    },
  ];

  const builtinNames = new Set<string>([
    ...BUILTIN_COMMANDS,
    ...commands.map((command) => command.name),
  ]);
  const dynamicCommands = new Map<string, SlashCommand>();

  const makeSkillCommand = (name: string, description: string): SlashCommand => ({
    name,
    description,
    run: async (args) => {
      await runSlashPrompt({
        busyMessage: "Cannot run a skill while the agent is working",
        run: async ({ appendUserBlock, setBusyActivity, submitText }) => {
          const loaded = ctx.resources.cached ?? (await ctx.resources.load());
          const current = loaded.skills.find((candidate) => candidate.name === name);
          if (!current || !current.userInvocable || current.visibility === "off") {
            ctx.getApp()?.notify(`Skill not available: ${name}`, "warn");
            return;
          }
          appendUserBlock(`/${name}${args ? ` ${args}` : ""}`);
          ctx.getApp()?.notify(`Loading skill ${name}…`);
          setBusyActivity(`loading ${name}`);
          const content = await readFile(current.path, "utf8");
          ctx.getApp()?.notify(`Running skill ${name}`);
          setBusyActivity("thinking");
          await submitText(
            `<skill name="${current.name}" path="${current.path}">\n${content}\n</skill>\n\n${args}`,
          );
        },
      });
    },
  });

  const makePromptCommand = (prompt: PromptTemplate): SlashCommand => ({
    name: prompt.name,
    description: prompt.description,
    run: async (args) => {
      await runSlashPrompt({
        busyMessage: "Cannot run a prompt template while the agent is working",
        run: async ({ appendUserBlock, setBusyActivity, submitText }) => {
          const expanded = expandTemplate(prompt.template, args);
          appendUserBlock(`/${prompt.name}${args ? ` ${args}` : ""}`);
          setBusyActivity("thinking");
          await submitText(expanded);
        },
      });
    },
  });

  const makeExtensionCommand = (command: ExtensionCommand): SlashCommand => ({
    name: command.name,
    description: command.description,
    run: (args) =>
      command.run(args, { notify: (message) => ctx.getApp()?.notify(message) }),
  });

  const addDynamic = (command: SlashCommand, notifyApp: boolean): void => {
    if (notifyApp) ctx.getApp()?.addCommand(command);
    if (!commands.some((candidate) => candidate.name === command.name)) {
      commands.push(command);
    }
  };

  const removeDynamic = (name: string, notifyApp: boolean): void => {
    if (notifyApp) ctx.getApp()?.removeCommand(name);
    const index = commands.findIndex((candidate) => candidate.name === name);
    if (index >= 0) commands.splice(index, 1);
  };

  const reconcileDynamicCommands = (notifyApp: boolean): void => {
    const desired = new Map<string, SlashCommand>();

    for (const skill of ctx.resources.cached?.skills ?? []) {
      if (!skill.userInvocable || skill.visibility === "off") continue;
      if (!skill.name || /\s/.test(skill.name)) continue;
      if (builtinNames.has(skill.name) || desired.has(skill.name)) continue;
      desired.set(skill.name, makeSkillCommand(skill.name, skill.description));
    }

    for (const prompt of ctx.resources.cached?.prompts ?? []) {
      if (!prompt.name || /\s/.test(prompt.name)) continue;
      if (builtinNames.has(prompt.name) || desired.has(prompt.name)) continue;
      desired.set(prompt.name, makePromptCommand(prompt));
    }

    for (const extCommand of ctx.extensions.getCommands()) {
      if (!extCommand.name || /\s/.test(extCommand.name)) continue;
      if (builtinNames.has(extCommand.name) || desired.has(extCommand.name)) continue;
      desired.set(extCommand.name, makeExtensionCommand(extCommand));
    }

    // Remove deleted, hidden, or renamed dynamic commands.
    for (const name of [...dynamicCommands.keys()]) {
      if (!desired.has(name)) {
        removeDynamic(name, notifyApp);
        dynamicCommands.delete(name);
      }
    }

    // Add new dynamic commands and replace existing ones so updated
    // descriptions, template bodies, and extension closures always take effect.
    for (const [name, nextCommand] of desired) {
      if (dynamicCommands.has(name)) {
        removeDynamic(name, notifyApp);
      }
      addDynamic(nextCommand, notifyApp);
      dynamicCommands.set(name, nextCommand);
    }
  };

  syncDynamicCommands = (): void => reconcileDynamicCommands(true);

  reconcileDynamicCommands(false);

  return {
    commands,
    syncDynamicCommands,
    syncSkillCommands: syncDynamicCommands,
  };
}
