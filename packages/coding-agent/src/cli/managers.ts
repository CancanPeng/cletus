import { execFileSync } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedItem, SlashCommand, TuiApp as TuiAppType } from "@cletus/tui";
import { agentTemplate, resolveEditorCommand, validateAgentName } from "../agents-manager.js";
import {
  configPath,
  writeJsonAtomic,
  type CletusConfig,
  type SkillVisibility,
} from "../config.js";
import type { AgentDefinition, LoadedResources, ResourceLoader } from "../resources/index.js";
import {
  installRegistrySkill,
  searchSkillRegistry,
  type RegistrySkill,
} from "../resources/skills-registry.js";
import type { AgentSession } from "../session/session.js";

export type ManagerCommandContext = {
  home: string;
  config: CletusConfig;
  resources: ResourceLoader;
  getApp: () => TuiAppType | undefined;
  getSession: () => AgentSession | undefined;
  syncSkillCommands: () => void;
};

export function createSkillsCommand(ctx: ManagerCommandContext): SlashCommand {
  return {
    name: "skills",
    description: "Manage skills",
    run: async () => {
      const app = ctx.getApp();
      const session = ctx.getSession();
      if (!session) return;
      if (session.agent.state.isStreaming) {
        app?.notify("Cannot manage skills while running", "warn");
        return;
      }
      const toItems = (skills: LoadedResources["skills"]): ManagedItem[] =>
        skills.map((skill) => ({
          id: skill.name,
          label: `${skill.name} · ${skill.source} — ${skill.description}`,
          state: skill.visibility === "user-invocable-only" ? "user-only" : skill.visibility,
          states: ["on", "name-only", "user-only", "off"],
        }));
      const loadItems = async (): Promise<ManagedItem[]> => {
        ctx.resources.reload();
        return toItems((await ctx.resources.load()).skills);
      };
      const install = async (entry: RegistrySkill): Promise<void> => {
        const approved = await app?.confirm(
          "Install skill",
          `${entry.source} · ${entry.skillId}\n\nInstall globally and copy into ~/.claude/skills?`,
        );
        if (approved !== "allow" && approved !== "session") return;
        app?.notify(`Installing ${entry.source}/${entry.skillId}…`);
        await installRegistrySkill(entry);
        ctx.syncSkillCommands();
        app?.notify(`Installed ${entry.name}`);
      };
      const installFromPackage = async (value: string): Promise<void> => {
        const split = value.lastIndexOf("#");
        if (split <= 0 || split === value.length - 1) {
          app?.notify("Use owner/repo#skill", "warn");
          return;
        }
        await install({
          id: value,
          source: value.slice(0, split),
          skillId: value.slice(split + 1),
          name: value.slice(split + 1),
          installs: 0,
        });
      };
      const registry = new Map<string, RegistrySkill>();
      let changed = false;
      try {
        await app?.manageTabs("Skills", [
          {
            kind: "list",
            id: "skills",
            title: "Skills",
            items: toItems((await ctx.resources.load()).skills),
            refresh: loadItems,
            onCycle: async (name, state) => {
              changed = true;
              const visibility: SkillVisibility =
                state === "user-only" ? "user-invocable-only" : (state as SkillVisibility);
              ctx.config.skillOverrides[name] = visibility;
              await writeJsonAtomic(configPath(ctx.home), ctx.config);
              ctx.resources.setSkillOverrides(ctx.config.skillOverrides);
            },
          },
          {
            kind: "search",
            id: "search",
            title: "Search",
            placeholder: "pdf, testing, design…",
            search: async (query, signal) => {
              const found = await searchSkillRegistry(query, signal);
              for (const entry of found) registry.set(entry.id, entry);
              return found.map((entry) => ({
                id: entry.id,
                label: `${entry.name} · ${entry.source} · ${entry.installs.toLocaleString()} installs`,
              }));
            },
            onAccept: async (result) => {
              const entry = registry.get(result.id);
              if (entry) await install(entry);
            },
          },
          {
            kind: "prompt",
            id: "install",
            title: "Install",
            placeholder: "owner/repo#skill",
            onSubmit: installFromPackage,
          },
        ]);
      } catch (error) {
        app?.notify(error instanceof Error ? error.message : String(error), "error");
      }
      ctx.resources.reload();
      await ctx.resources.load();
      ctx.syncSkillCommands();
      if (changed) app?.notify("Skills saved");
    },
  };
}

export function createAgentsCommand(ctx: ManagerCommandContext): SlashCommand {
  return {
    name: "agents",
    description: "Manage subagent definitions",
    run: async () => {
      const app = ctx.getApp();
      const session = ctx.getSession();
      if (!session) return;
      if (session.agent.state.isStreaming) {
        app?.notify("Cannot manage agents while running", "warn");
        return;
      }
      const agentsDir = join(ctx.home, "agents");
      const toItems = (agents: AgentDefinition[]): ManagedItem[] =>
        agents.map((def) => ({
          id: def.name,
          label: `${def.name} · ${def.source}${def.model ? ` · ${def.model}` : ""}${def.tools ? ` · ${def.tools.length} tools` : ""} — ${def.description}`,
          state: ctx.config.agentOverrides[def.name] ?? "on",
          states: ["on", "off"],
        }));
      const loadItems = async (): Promise<ManagedItem[]> => {
        ctx.resources.reload();
        return toItems((await ctx.resources.load()).agents);
      };
      const reloadAgents = async (): Promise<void> => {
        await ctx.getSession()?.reloadAgents();
        app?.notify("Agents reloaded");
      };
      const editPath = async (path: string): Promise<void> => {
        const editor = resolveEditorCommand(process.env, (cmd) => {
          try {
            execFileSync("which", [cmd], { stdio: "ignore" });
            return true;
          } catch {
            return false;
          }
        });
        if (!editor || !app) {
          app?.notify(`No editor found. Edit manually: ${path}`, "warn");
          return;
        }
        await app.editFile(path, editor);
        await reloadAgents();
      };
      const openAgent = async (id: string): Promise<void> => {
        const def = (await ctx.resources.load()).agents.find((a) => a.name === id);
        if (!def) return;
        if (def.path) {
          await editPath(def.path);
          return;
        }
        // Builtin: create a same-name override in the user dir (never
        // clobber an existing file — edit that instead).
        app?.notify(
          `Built-in agents cannot be edited directly — creating an override at ~/.cletus/agents/${def.name}.md`,
        );
        const path = join(agentsDir, `${def.name}.md`);
        try {
          await access(path);
        } catch {
          await mkdir(agentsDir, { recursive: true });
          await writeFile(path, agentTemplate(def), "utf8");
        }
        await editPath(path);
      };
      const createAgent = async (value: string): Promise<void> => {
        const name = value.trim();
        if (!validateAgentName(name)) {
          app?.notify("Agent names may only contain letters, digits, - and _", "warn");
          return;
        }
        const existing = (await ctx.resources.load()).agents.find((a) => a.name === name);
        if (existing) {
          app?.notify(`${name} already exists — edit it from the list`, "warn");
          return;
        }
        await mkdir(agentsDir, { recursive: true });
        const path = join(agentsDir, `${name}.md`);
        // A skipped/misnamed file may not be in the loaded list; never
        // clobber an existing file on disk either.
        try {
          await access(path);
          app?.notify(`${path} already exists — edit it from the list`, "warn");
          return;
        } catch {
          // not present: create below
        }
        await writeFile(path, agentTemplate({ name }), "utf8");
        await editPath(path);
      };
      try {
        await app?.manageTabs("Agents", [
          {
            kind: "list",
            id: "agents",
            title: "Agents",
            items: toItems((await ctx.resources.load()).agents),
            refresh: loadItems,
            onCycle: async (name, state) => {
              ctx.config.agentOverrides[name] = state === "off" ? "off" : "on";
              await writeJsonAtomic(configPath(ctx.home), ctx.config);
              ctx.getSession()?.refreshTools();
            },
            onOpen: (item) => {
              void openAgent(item.id).catch((error: unknown) => {
                app?.notify(error instanceof Error ? error.message : String(error), "error");
              });
            },
          },
          {
            kind: "prompt",
            id: "new",
            title: "New",
            placeholder: "agent name (letters, digits, - _)",
            closeOnSubmit: true,
            onSubmit: createAgent,
          },
        ]);
      } catch (error) {
        app?.notify(error instanceof Error ? error.message : String(error), "error");
      }
      await ctx.getSession()?.reloadAgents();
    },
  };
}
