import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import type { AgentTool, JsonValue, ToolResult } from "@cletus/agent";
import type { SessionManager } from "../session/manager.js";
import type {
  ExtensionAPI,
  ExtensionCommand,
  ExtensionEvent,
  ExtensionHandler,
  ExtensionModule,
} from "./types.js";

const VALID_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

type LoadedExtension = {
  path: string;
  tools: AgentTool[];
  commands: Map<string, ExtensionCommand>;
  handlers: Map<string, ExtensionHandler[]>;
  pendingEntries: Array<{ customType: string; data: JsonValue }>;
};

export class ExtensionHost {
  private readonly cwd: string;
  private readonly home: string;
  private readonly trustProject: boolean;
  private readonly builtinTools: Set<string>;
  private readonly builtinCommands: Set<string>;
  private notify: (text: string, level?: "info" | "warn" | "error") => void;
  private readonly extensions: LoadedExtension[] = [];
  private manager: SessionManager | undefined;
  private startEmitted = false;
  private reloadGeneration = 0;
  private loaded = false;
  private loadPromise: Promise<void> | undefined;

  constructor(opts: {
    cwd: string;
    home: string;
    trustProject: boolean;
    builtinToolNames: string[];
    builtinCommands: string[];
    notify?: (text: string, level?: "info" | "warn" | "error") => void;
  }) {
    this.cwd = opts.cwd;
    this.home = opts.home;
    this.trustProject = opts.trustProject;
    this.builtinTools = new Set(opts.builtinToolNames);
    this.builtinCommands = new Set(opts.builtinCommands);
    this.notify = opts.notify ?? (() => undefined);
  }

  private log(message: string): void {
    const path = join(this.home, "logs", "extensions.log");
    void mkdir(join(this.home, "logs"), { recursive: true })
      .then(() => appendFile(path, `${new Date().toISOString()} ${message}\n`, "utf8"))
      .catch(() => undefined);
  }

  private async moduleFiles(): Promise<string[]> {
    const dirs = [join(this.home, "extensions")];
    if (this.trustProject) dirs.push(join(this.cwd, ".cletus", "extensions"));
    const files: string[] = [];
    for (const dir of dirs) {
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        const names: string[] = [];
        for (const entry of entries) {
          if (
            !entry.name.endsWith(".ts") &&
            !entry.name.endsWith(".mjs") &&
            !entry.name.endsWith(".js")
          ) {
            continue;
          }
          if (entry.isFile()) {
            names.push(entry.name);
          } else if (entry.isSymbolicLink()) {
            try {
              if ((await stat(join(dir, entry.name))).isFile()) {
                names.push(entry.name);
              }
            } catch {
              // broken symlink
            }
          }
        }
        names.sort();
        for (const name of names) {
          files.push(join(dir, name));
        }
      } catch {
        // missing directory
      }
    }
    return files;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    const promise = this.loadInternal();
    this.loadPromise = promise;
    try {
      await promise;
      this.loaded = true;
    } finally {
      if (this.loadPromise === promise) this.loadPromise = undefined;
    }
  }

  private async loadInternal(): Promise<void> {
    this.reloadGeneration += 1;
    this.extensions.length = 0;
    const files = await this.moduleFiles();
    if (files.length === 0) return;
    const jiti = createJiti(import.meta.url, {
      interopDefault: true,
      moduleCache: false,
      fsCache: false,
    });
    for (const path of files) {
      const extension: LoadedExtension = {
        path,
        tools: [],
        commands: new Map(),
        handlers: new Map(),
        pendingEntries: [],
      };
      const api: ExtensionAPI = {
        on: (type, handler) => {
          const list = extension.handlers.get(type) ?? [];
          list.push(handler);
          extension.handlers.set(type, list);
        },
        registerTool: (tool) => {
          if (typeof tool?.name !== "string" || !VALID_TOOL_NAME.test(tool.name)) {
            const msg = `Invalid extension tool name "${String(tool?.name)}" (${path}): must match /^[A-Za-z0-9_-]{1,64}$/`;
            this.log(msg);
            this.notify(msg, "warn");
            return;
          }
          if (tool.name.startsWith("mcp__")) {
            const msg = `Reserved extension tool name "${tool.name}" (${path}): "mcp__" prefix is reserved for MCP tools`;
            this.log(msg);
            this.notify(msg, "warn");
            return;
          }
          if (this.builtinTools.has(tool.name)) {
            this.log(`Extension tool name conflict: ${tool.name} (${path})`);
            return;
          }
          if ([...this.extensions, extension].some((e) => e.tools.some((t) => t.name === tool.name))) {
            this.log(`Extension tool name conflict: ${tool.name} (${path})`);
            return;
          }
          extension.tools.push(tool);
        },
        registerCommand: (name, def) => {
          const command = name.replace(/^\//, "");
          if (this.builtinCommands.has(command) || extension.commands.has(command)) {
            this.log(`Extension command name conflict: ${command} (${path})`);
            return;
          }
          if ([...this.extensions].some((e) => e.commands.has(command))) {
            this.log(`Extension command name conflict: ${command} (${path})`);
            return;
          }
          extension.commands.set(command, { name: command, ...def });
        },
        appendEntry: (customType, data) => {
          if (this.manager) {
            void this.manager
              .appendCustom(customType, data)
              .catch((error: unknown) => this.log(`appendEntry failed: ${String(error)}`));
          } else {
            extension.pendingEntries.push({ customType, data });
          }
        },
      };

      try {
        const moduleUrl = `${pathToFileURL(path).href}?v=${this.reloadGeneration}`;
        const loaded: unknown = await jiti.evalModule(await readFile(path, "utf8"), {
          id: moduleUrl,
          filename: path,
          async: true,
          forceTranspile: true,
        });
        const factory =
          typeof loaded === "function"
            ? (loaded as ExtensionModule)
            : loaded && typeof loaded === "object" && "default" in loaded && typeof loaded.default === "function"
              ? (loaded.default as ExtensionModule)
              : undefined;
        if (!factory) {
          this.log(`Extension ${path} has no default export`);
          continue;
        }
        await factory(api);
        this.extensions.push(extension);
      } catch (error) {
        this.log(
          `Extension ${path} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
        this.notify(`Extension failed: ${path}`, "warn");
      }
    }
  }

  bindSession(opts: {
    manager: SessionManager;
    notify?: (text: string, level?: "info" | "warn" | "error") => void;
  }): void {
    this.manager = opts.manager;
    if (opts.notify) this.notify = opts.notify;
    for (const extension of this.extensions) {
      for (const entry of extension.pendingEntries.splice(0)) {
        void this.manager
          .appendCustom(entry.customType, entry.data)
          .catch((error: unknown) => this.log(`appendEntry failed: ${String(error)}`));
      }
    }
    if (!this.startEmitted) {
      this.startEmitted = true;
      void this.emit({ type: "session_start", cwd: this.cwd });
    }
  }

  getTools(): AgentTool[] {
    return this.extensions.flatMap((extension) => extension.tools);
  }

  getCommands(): ExtensionCommand[] {
    return this.extensions.flatMap((extension) => [...extension.commands.values()]);
  }

  async emit(event: ExtensionEvent): Promise<{ block?: boolean; reason?: string } | void> {
    for (const extension of this.extensions) {
      for (const handler of extension.handlers.get(event.type) ?? []) {
        try {
          const result = await handler(event);
          if (event.type === "before_tool_call" && result?.block) {
            return result.reason !== undefined
              ? { block: true, reason: result.reason }
              : { block: true };
          }
        } catch (error) {
          this.log(
            `Extension handler failed (${extension.path}): ${
              error instanceof Error ? (error.stack ?? error.message) : String(error)
            }`,
          );
          this.notify("Extension handler failed; see extension log", "warn");
        }
      }
    }
    return undefined;
  }

  async beforeToolCall(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ block?: boolean; reason?: string } | void> {
    return this.emit({ type: "before_tool_call", toolName, args });
  }

  async afterToolCall(
    toolName: string,
    args: Record<string, unknown>,
    result: ToolResult,
  ): Promise<void> {
    await this.emit({ type: "after_tool_call", toolName, args, result });
  }

  async reload(): Promise<void> {
    if (this.loadPromise) await this.loadPromise;
    await this.emit({ type: "session_shutdown" });
    this.extensions.length = 0;
    this.loaded = false;
    this.startEmitted = false;
    await this.load();
    if (this.manager) this.bindSession({ manager: this.manager });
  }

  async dispose(): Promise<void> {
    if (this.loadPromise) await this.loadPromise;
    await this.emit({ type: "session_shutdown" });
    this.extensions.length = 0;
    this.loaded = false;
    this.startEmitted = false;
  }
}