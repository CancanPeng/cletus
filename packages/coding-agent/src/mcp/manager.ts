import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentTool, ToolResult } from "@cletus/agent";
import { truncateHead } from "../tools/truncate.js";
import { loadMcpConfig, type McpServerConfig } from "./config.js";

const DEFAULT_TIMEOUT_SECONDS = 30;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 600;
const MAX_TOOL_NAME_LENGTH = 64;
const TOOL_NAME_HASH_LENGTH = 8;

type ListedMcpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

type ServerState = {
  name: string;
  config: McpServerConfig;
  client: Client | undefined;
  connected: boolean;
  error?: string;
  rawTools: ListedMcpTool[];
  tools: AgentTool[];
  toolCount: number;
  timeoutMs: number;
};

type ActiveConnection = {
  abort: () => void;
  close: () => Promise<void>;
};

export function resolveMcpTimeoutMs(timeoutSeconds: number | undefined): number {
  if (
    typeof timeoutSeconds !== "number" ||
    !Number.isFinite(timeoutSeconds) ||
    timeoutSeconds <= 0
  ) {
    return DEFAULT_TIMEOUT_SECONDS * 1000;
  }
  const clamped = Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, timeoutSeconds));
  return Math.round(clamped * 1000);
}

function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function rawToolHash(server: string, tool: string): string {
  return createHash("sha1")
    .update(`${server}\0${tool}`)
    .digest("hex")
    .slice(0, TOOL_NAME_HASH_LENGTH);
}

function fitWithSuffix(base: string, suffix: string): string {
  const maxPrefix = Math.max(0, MAX_TOOL_NAME_LENGTH - suffix.length);
  return `${base.slice(0, maxPrefix)}${suffix}`;
}

function baseToolName(server: string, tool: string): string {
  const raw = `mcp__${sanitize(server)}__${sanitize(tool)}`;
  if (raw.length <= MAX_TOOL_NAME_LENGTH) return raw;
  return fitWithSuffix(raw, `_${rawToolHash(server, tool)}`);
}

export function allocateMcpToolName(
  server: string,
  tool: string,
  used: Set<string>,
  forceHash = false,
): string {
  const raw = `mcp__${sanitize(server)}__${sanitize(tool)}`;
  const hashed = fitWithSuffix(raw, `_${rawToolHash(server, tool)}`);
  const initial = forceHash || raw.length > MAX_TOOL_NAME_LENGTH ? hashed : raw;
  if (!used.has(initial)) {
    used.add(initial);
    return initial;
  }
  if (!used.has(hashed)) {
    used.add(hashed);
    return hashed;
  }
  let suffix = 2;
  while (true) {
    const candidate = fitWithSuffix(hashed, `_${suffix++}`);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function textContent(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== "object") return { text: "", isError: false };
  const isError = "isError" in result && result.isError === true;
  if (!("content" in result) || !Array.isArray(result.content)) {
    return { text: "", isError };
  }
  const parts: string[] = [];
  for (const block of result.content) {
    if (!block || typeof block !== "object") continue;
    if (
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    } else if ("type" in block && typeof block.type === "string") {
      parts.push(`[unsupported content type: ${block.type}]`);
    }
  }
  return { text: parts.join("\n"), isError };
}

export class McpManager {
  private readonly servers = new Map<string, ServerState>();
  private readonly activeConnections = new Set<ActiveConnection>();
  private readonly cwd: string;
  private readonly home: string;
  private readonly trustProject: boolean;
  private startPromise: Promise<void> | undefined;
  private generation = 0;

  private constructor(cwd: string, home: string, trustProject: boolean) {
    this.cwd = cwd;
    this.home = home;
    this.trustProject = trustProject;
  }

  private createServerState(name: string, config: McpServerConfig): ServerState {
    return {
      name,
      config,
      client: undefined,
      connected: false,
      rawTools: [],
      tools: [],
      toolCount: 0,
      timeoutMs: resolveMcpTimeoutMs(config.timeout),
    };
  }

  static async create(
    cwd: string,
    home: string,
    opts: { trustProject: boolean },
  ): Promise<McpManager> {
    const manager = new McpManager(cwd, home, opts.trustProject);
    const configs = await loadMcpConfig(cwd, home, opts.trustProject);
    for (const [name, config] of Object.entries(configs)) {
      manager.servers.set(name, manager.createServerState(name, config));
    }
    return manager;
  }

  private rebuildTools(): void {
    const sanitizedServerCounts = new Map<string, number>();
    for (const name of this.servers.keys()) {
      const sanitized = sanitize(name);
      sanitizedServerCounts.set(sanitized, (sanitizedServerCounts.get(sanitized) ?? 0) + 1);
    }

    const baseCounts = new Map<string, number>();
    for (const state of this.servers.values()) {
      if (!state.connected || !state.client) continue;
      for (const tool of state.rawTools) {
        const key = baseToolName(state.name, tool.name);
        baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
      }
    }

    const used = new Set<string>();
    for (const state of this.servers.values()) {
      if (!state.connected || !state.client) {
        state.tools = [];
        state.toolCount = 0;
        continue;
      }
      const client = state.client;
      const timeoutMs = state.timeoutMs;
      const ambiguousServer = (sanitizedServerCounts.get(sanitize(state.name)) ?? 0) > 1;
      state.tools = state.rawTools.map((tool) => {
        const base = baseToolName(state.name, tool.name);
        const forceHash = ambiguousServer || (baseCounts.get(base) ?? 0) > 1;
        const name = allocateMcpToolName(state.name, tool.name, used, forceHash);
        const schema =
          tool.inputSchema && typeof tool.inputSchema === "object"
            ? (tool.inputSchema as Record<string, unknown>)
            : { type: "object" };
        return {
          name,
          snippet: tool.description?.split("\n")[0]?.slice(0, 120) ?? `MCP tool ${tool.name}`,
          description: tool.description ?? `MCP tool ${tool.name} from ${state.name}`,
          parameters: schema,
          execute: async (params, ctx): Promise<ToolResult> => {
            const result = await client.callTool(
              { name: tool.name, arguments: params },
              undefined,
              { signal: ctx.signal, timeout: timeoutMs },
            );
            const { text, isError } = textContent(result);
            const output = text ? truncateHead(text).text : "MCP tool returned no text";
            return {
              isError,
              content: [{ type: "text", text: output }],
            };
          },
        } satisfies AgentTool;
      });
      state.toolCount = state.tools.length;
    }
  }

  private async connectServer(state: ServerState, gen: number): Promise<void> {
    if (gen !== this.generation) return;
    const config = state.config;
    const timeoutMs = resolveMcpTimeoutMs(config.timeout);
    state.timeoutMs = timeoutMs;
    const controller = new AbortController();
    let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
    let client: Client | undefined;
    let closePromise: Promise<void> | undefined;

    const closeConnection = (): Promise<void> => {
      if (closePromise) return closePromise;
      controller.abort();
      closePromise = (async () => {
        await client?.close().catch(() => undefined);
        await transport?.close().catch(() => undefined);
      })();
      return closePromise;
    };

    const handle: ActiveConnection = {
      abort: () => controller.abort(),
      close: closeConnection,
    };
    this.activeConnections.add(handle);

    try {
      transport = config.url
        ? new StreamableHTTPClientTransport(new URL(config.url), {
            ...(config.headers ? { requestInit: { headers: config.headers } } : {}),
          })
        : new StdioClientTransport({
            command: config.command ?? "",
            args: config.args ?? [],
            stderr: "ignore",
            ...(config.env ? { env: config.env } : {}),
            ...(config.cwd ? { cwd: config.cwd } : {}),
          });
      client = new Client({ name: "cletus", version: "0.2.0" }, { capabilities: {} });

      if (gen !== this.generation || controller.signal.aborted) {
        await closeConnection();
        return;
      }

      const timeoutState = Promise.withResolvers<never>();
      const abortState = Promise.withResolvers<never>();
      timeoutState.promise.catch(() => undefined);
      abortState.promise.catch(() => undefined);
      const onAbort = () => abortState.reject(new Error("MCP connection aborted"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => timeoutState.reject(new Error(`MCP connect timeout after ${timeoutMs}ms`)),
        timeoutMs,
      );
      try {
        const connectPromise = client.connect(transport, {
          timeout: timeoutMs,
          signal: controller.signal,
        });
        connectPromise.catch(() => undefined);
        await Promise.race([connectPromise, timeoutState.promise, abortState.promise]);
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", onAbort);
      }

      if (gen !== this.generation || controller.signal.aborted) {
        await closeConnection();
        return;
      }

      const listed = await client.listTools(undefined, {
        timeout: timeoutMs,
        signal: controller.signal,
      });

      if (gen !== this.generation || controller.signal.aborted) {
        await closeConnection();
        return;
      }

      state.client = client;
      state.connected = true;
      delete state.error;
      state.rawTools = listed.tools;
      this.rebuildTools();
    } catch (error) {
      await closeConnection();
      this.activeConnections.delete(handle);
      if (gen === this.generation) {
        state.connected = false;
        state.rawTools = [];
        state.tools = [];
        state.toolCount = 0;
        state.client = undefined;
        state.error = error instanceof Error ? error.message : String(error);
        this.rebuildTools();
      }
    } finally {
      if (closePromise) {
        this.activeConnections.delete(handle);
      }
    }
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    const gen = this.generation;
    const promise = Promise.allSettled(
      [...this.servers.values()].map((state) => this.connectServer(state, gen)),
    ).then(() => undefined);
    this.startPromise = promise;
    return promise;
  }

  getTools(): AgentTool[] {
    return [...this.servers.values()].flatMap((state) => state.tools);
  }

  getStatus(): Array<{ name: string; connected: boolean; toolCount: number; error?: string }> {
    return [...this.servers.values()].map((state) => {
      const status: { name: string; connected: boolean; toolCount: number; error?: string } = {
        name: state.name,
        connected: state.connected,
        toolCount: state.toolCount,
      };
      if (state.error !== undefined) status.error = state.error;
      return status;
    });
  }

  async reload(): Promise<void> {
    await this.dispose();
    const reloadGen = this.generation;
    const configs = await loadMcpConfig(this.cwd, this.home, this.trustProject);
    if (reloadGen !== this.generation) return;
    this.servers.clear();
    for (const [name, config] of Object.entries(configs)) {
      this.servers.set(name, this.createServerState(name, config));
    }
    await this.start();
  }

  async dispose(): Promise<void> {
    this.generation += 1;
    this.startPromise = undefined;
    const connections = [...this.activeConnections];
    this.activeConnections.clear();
    for (const connection of connections) {
      connection.abort();
    }
    for (const state of this.servers.values()) {
      state.client = undefined;
      state.connected = false;
      state.rawTools = [];
      state.tools = [];
      state.toolCount = 0;
      delete state.error;
    }
    await Promise.allSettled(connections.map((connection) => connection.close()));
  }
}