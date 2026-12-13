import { readFile } from "node:fs/promises";
import type { SlashCommand, TuiApp as TuiAppType } from "@cletus/tui";
import {
  configPath,
  resolveModel,
  writeJsonAtomic,
  type AuthStore,
  type CletusConfig,
} from "../config.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { McpManager } from "../mcp/manager.js";
import type { PermissionPolicy } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import { expandTemplate } from "../resources/prompts.js";
import { runFork } from "../session/fork.js";
import { sessionLabel } from "../session/label.js";
import { SessionManager } from "../session/manager.js";
import type { AgentSession } from "../session/session.js";
import { contextReport } from "../session/usage.js";
import { contextLabel } from "./helpers.js";
import { createAgentsCommand, createSkillsCommand } from "./managers.js";

export type AttachOptions = {
  /** Restore startup YOLO mode (`--yolo` or off), as documented for `/new` and `/resume`. */
  restoreStartupYolo?: boolean;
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
  refreshHeader: () => Promise<void>;
  updateTheme: () => Promise<void>;
  getLastDuration: () => string | undefined;
  startConversation: () => number;
};

export function createSlashCommands(ctx: SlashCommandContext): {
  commands: SlashCommand[];
  syncSkillCommands: () => void;
} {
  let syncSkillCommands = (): void => {};

  const managerCtx = {
    home: ctx.home,
    config: ctx.config,
    resources: ctx.resources,
    getApp: ctx.getApp,
    getSession: ctx.getSession,
    syncSkillCommands: () => syncSkillCommands(),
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
        if (ctx.getSession()?.agent.state.isStreaming) {
          app?.notify("Cannot /new while running", "warn");
          return;
        }
        const manager = await SessionManager.create(ctx.cwd, { home: ctx.home });
        await ctx.attach(manager, { restoreStartupYolo: true });
        app?.clearTranscript();
        app?.notify(`New session ${manager.sessionId.slice(0, 8)}`);
      },
    },
    {
      name: "resume",
      description: "Resume a session",
      run: async () => {
        const app = ctx.getApp();
        const session = ctx.getSession();
        if (session?.agent.state.isStreaming) {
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
        if (choice === session?.manager.filePath) {
          app?.notify("Already in this session");
          return;
        }
        const manager = await SessionManager.open(choice);
        await ctx.attach(manager, { restoreStartupYolo: true });
        ctx.renderHistory(manager);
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
          isStreaming: session.agent.state.isStreaming,
          select: async (title, items) => app?.select(title, items),
        });
        if (outcome.status === "busy") {
          app?.notify("Cannot /fork while running", "warn");
          return;
        }
        if (outcome.status === "cancelled") return;
        // Preserve current policy.yolo on /fork so an explicit /yolo off is never undone.
        await ctx.attach(outcome.manager);
        ctx.renderHistory(outcome.manager);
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
        if (session.agent.state.isStreaming) {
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
        if (args) {
          const model = resolveModel(ctx.config, ctx.auth, args);
          await session.switchModel(model);
          await ctx.refreshHeader();
          return;
        }
        const choice = await app?.select(
          "Select model",
          ctx.config.models.map((model) => ({
            label: model.ref ?? `${model.provider}/${model.id}`,
            value: model.ref ?? `${model.provider}/${model.id}`,
          })),
        );
        if (!choice) return;
        const model = resolveModel(ctx.config, ctx.auth, choice);
        await session.switchModel(model);
        await ctx.refreshHeader();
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
        await writeJsonAtomic(configPath(ctx.home), ctx.config);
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
        await writeJsonAtomic(configPath(ctx.home), ctx.config);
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
        if (action === "add") {
          if (!rule) {
            app?.notify("Usage: /permissions add <glob>", "warn");
            return;
          }
          if (rules.includes(rule)) {
            app?.notify(`Already allowed: ${rule}`);
            return;
          }
          rules.push(rule);
        } else if (action === "remove") {
          if (!rule) {
            app?.notify("Usage: /permissions remove <glob>", "warn");
            return;
          }
          const index = rules.indexOf(rule);
          if (index < 0) {
            app?.notify(`Rule not found: ${rule}`, "warn");
            return;
          }
          rules.splice(index, 1);
        } else if (action === "reset") {
          rules.length = 0;
        } else {
          app?.notify("Usage: /permissions list|add|remove|reset", "warn");
          return;
        }
        await writeJsonAtomic(configPath(ctx.home), ctx.config);
        ctx.policy.setAllowWrite(rules);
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
        await writeJsonAtomic(configPath(ctx.home), ctx.config);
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
        if (session.agent.state.isStreaming) {
          app?.notify("Cannot /reload while running", "warn");
          return;
        }
        await session.reload();
        await ctx.resources.load();
        syncSkillCommands();
        app?.notify("Reloaded");
      },
    },
  ];

  const commandNames = new Set(commands.map((command) => command.name));
  const skillCommands = new Map<string, SlashCommand>();

  const makeSkillCommand = (name: string, description: string): SlashCommand => ({
    name,
    description,
    run: async (args) => {
      const app = ctx.getApp();
      const session = ctx.getSession();
      if (!session) return;
      if (session.agent.state.isStreaming) {
        app?.notify("Cannot run a skill while the agent is working", "warn");
        return;
      }
      const loaded = ctx.resources.cached ?? (await ctx.resources.load());
      const current = loaded.skills.find((candidate) => candidate.name === name);
      if (!current || !current.userInvocable || current.visibility === "off") {
        app?.notify(`Skill not available: ${name}`, "warn");
        return;
      }
      app?.appendBlock({
        id: `skill-${Date.now()}`,
        kind: "user",
        text: `/${name}${args ? ` ${args}` : ""}`,
      });
      app?.notify(`Loading skill ${name}…`);
      const startedAt = ctx.startConversation();
      app?.setStatus({
        busy: true,
        model: session.model.ref ?? session.model.id,
        tokens: "",
        queue: session.agent.queuedMessageCount,
        activity: `loading ${name}`,
        context: contextLabel(session),
        startedAt,
      });
      try {
        const content = await readFile(current.path, "utf8");
        app?.notify(`Running skill ${name}`);
        await session.prompt(
          `<skill name="${current.name}" path="${current.path}">\n${content}\n</skill>\n\n${args}`,
        );
      } catch (error) {
        app?.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      } finally {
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
    },
  });

  for (const skill of ctx.resources.cached?.skills ?? []) {
    if (!skill.userInvocable || skill.visibility === "off") continue;
    if (/\s/.test(skill.name) || commandNames.has(skill.name)) continue;
    commandNames.add(skill.name);
    const command = makeSkillCommand(skill.name, skill.description);
    skillCommands.set(skill.name, command);
    commands.push(command);
  }

  syncSkillCommands = (): void => {
    const app = ctx.getApp();
    const skills = ctx.resources.cached?.skills ?? [];
    for (const skill of skills) {
      const visible = skill.userInvocable && skill.visibility !== "off";
      const existing = skillCommands.get(skill.name);
      if (!visible && existing) {
        app?.removeCommand(skill.name);
        skillCommands.delete(skill.name);
        commandNames.delete(skill.name);
        continue;
      }
      if (
        visible &&
        !existing &&
        !commandNames.has(skill.name) &&
        !/\s/.test(skill.name)
      ) {
        const command = makeSkillCommand(skill.name, skill.description);
        skillCommands.set(skill.name, command);
        commandNames.add(skill.name);
        app?.addCommand(command);
      }
    }
  };

  for (const prompt of ctx.resources.cached?.prompts ?? []) {
    if (commandNames.has(prompt.name)) continue;
    commandNames.add(prompt.name);
    commands.push({
      name: prompt.name,
      description: prompt.description,
      run: async (args) => {
        const session = ctx.getSession();
        if (!session) return;
        await session.prompt(expandTemplate(prompt.template, args));
      },
    });
  }

  for (const command of ctx.extensions.getCommands()) {
    if (commandNames.has(command.name)) continue;
    commandNames.add(command.name);
    commands.push({
      name: command.name,
      description: command.description,
      run: (args) =>
        command.run(args, { notify: (message) => ctx.getApp()?.notify(message) }),
    });
  }

  return { commands, syncSkillCommands };
}
