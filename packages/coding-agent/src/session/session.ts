import {
  streamSimple,
  estimateContextTokens,
  type AssistantMessage,
  type ImageAttachment,
  type LlmContext,
  type Model,
  type StreamFn,
} from "@cletus/ai";
import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type PrepareRequestContext,
  type PrepareRequestResult,
} from "@cletus/agent";
import type { CletusConfig, AuthStore } from "../config.js";
import { cletusHome, resolveApiKey, resolveModel } from "../config.js";
import type { PermissionPolicy } from "../permissions/policy.js";
import type { ResourceLoader } from "../resources/index.js";
import { buildSystemPrompt } from "../prompt/system.js";
import {
  createCoreTools,
  type SubagentRequest,
} from "../tools/index.js";
import { createSubagentRunner } from "../subagent.js";
import { createTaskTool } from "../tools/task.js";
import { SessionManager } from "./manager.js";
import { buildProjection } from "./context.js";
import { summarizeUsage, type UsageStats } from "./usage.js";
import { compact, selectCut, shouldCompact } from "./compaction.js";
import type { McpManager } from "../mcp/manager.js";
import type { ExtensionHost } from "../extensions/host.js";

export type CompactionProgress =
  | { type: "start" }
  | { type: "done"; tokensBefore: number; tokensAfter: number }
  | { type: "error"; message: string };

export type CreateSessionOptions = {
  cwd: string;
  config: CletusConfig;
  auth: AuthStore;
  model: Model;
  sessionManager?: SessionManager;
  permissions: PermissionPolicy;
  resources: ResourceLoader;
  mcp?: McpManager;
  extensions?: ExtensionHost;
  onNotice?: (text: string, level?: "info" | "warn" | "error") => void;
  onCompaction?: (event: CompactionProgress) => void;
  streamFn?: StreamFn;
  home?: string;
};

export class AgentSession {
  readonly agent: Agent;
  readonly manager: SessionManager;
  model: Model;
  private readonly options: CreateSessionOptions;
  private readonly home: string;
  private resources: Awaited<ReturnType<ResourceLoader["load"]>>;
  private readonly streamFn: StreamFn;
  private readonly persisted = new WeakSet<AgentMessage>();
  private imageWarnedMessages = new WeakSet<AgentMessage>();
  private systemPrompt = "";

  private constructor(options: CreateSessionOptions, manager: SessionManager) {
    this.options = options;
    this.manager = manager;
    this.model = options.model;
    this.home = options.home ?? cletusHome();
    this.streamFn = options.streamFn ?? streamSimple;
    this.agent = new Agent({
      model: this.model,
      streamFn: this.streamFn,
      cwd: options.cwd,
      initialState: { messages: [], tools: [] },
      maxTurns: options.config.maxTurns,
      maxAutoContinues: options.config.maxAutoContinues,
      getApiKey: (model) => resolveApiKey(options.config, options.auth, model),
      convertToLlm: (messages) => this.toLlmMessages(messages),
      prepareRequest: (ctx) => this.prepareRequest(ctx),
      beforeToolCall: async (call, args) => this.beforeToolCall(call.name, args),
      afterToolCall: async (call, result) => {
        await options.extensions?.afterToolCall(call.name, call.arguments, result);
      },
    });
    this.resources = {
      skills: [],
      prompts: [],
      contextFiles: [],
      readOnlyRoots: [],
      agents: [],
      agentWarnings: [],
    };
  }

  static async create(options: CreateSessionOptions): Promise<AgentSession> {
    const manager = options.sessionManager ?? (await SessionManager.create(options.cwd));
    const session = new AgentSession(options, manager);
    session.resources = await options.resources.load();
    options.permissions.setReadOnlyRoots(session.resources.readOnlyRoots);
    for (const warning of session.resources.agentWarnings) {
      options.onNotice?.(warning, "warn");
    }
    const projection = buildProjection(manager);
    let model = options.model;
    const branch = manager.getBranch();
    for (const entry of branch) {
      if (entry.type === "model_change") {
        try {
          model = resolveModel(options.config, options.auth, entry.ref);
        } catch (error) {
          options.onNotice?.(
            `Could not restore model ${entry.ref}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            "warn",
          );
        }
      }
    }
    session.model = model;
    session.agent.replaceProjection(projection.messages);
    session.agent.setModel(model);
    session.systemPrompt = buildSystemPrompt({
      cwd: options.cwd,
      tools: [],
      contextFiles: session.resources.contextFiles,
      skills: session.resources.skills,
    });
    session.refreshTools();
    session.agent.subscribe((event) => session.handleEvent(event));
    options.extensions?.bindSession({
      manager,
      notify: (message) => options.onNotice?.(message, "warn"),
    });
    return session;
  }

  private toolsFor(
    cwd: string,
    excludeTask: boolean,
    policy: PermissionPolicy,
    model: Model = this.model,
  ): AgentTool[] {
    const core = createCoreTools({
      cwd,
      policy,
      home: this.home,
      model,
      sessionId: this.manager.sessionId,
      webSearch: this.options.config.webSearch,
    });
    if (excludeTask) return core;
    // Agents with unresolvable model refs are dropped from the delegation
    // list (with a warning) so one bad definition cannot break the tool.
    const agents = this.resources.agents
      .filter((def) => this.options.config.agentOverrides[def.name] !== "off")
      .filter((def) => {
        if (!def.model) return true;
        try {
          resolveModel(this.options.config, this.options.auth, def.model);
          return true;
        } catch {
          this.options.onNotice?.(
            `Agent ${def.name} disabled: unknown model "${def.model}"`,
            "warn",
          );
          return false;
        }
      });
    const subagent = createSubagentRunner({
      cwd,
      model,
      streamFn: this.streamFn,
      policy,
      createTools: (childCwd, extra) =>
        this.toolsFor(childCwd, extra.excludeTask, extra.policy, extra.model ?? model),
      buildSystemPrompt: (tools, def) =>
        buildSystemPrompt({
          cwd,
          tools,
          contextFiles: def.omitContext ? [] : this.resources.contextFiles,
          skills: def.omitContext ? [] : this.resources.skills,
          persona: def.prompt,
        }),
      getApiKey: (model) => resolveApiKey(this.options.config, this.options.auth, model),
      agents,
      resolveModel: (ref) => resolveModel(this.options.config, this.options.auth, ref),
      ...(this.options.extensions
        ? {
            beforeToolCall: (toolName, args) =>
              this.options.extensions!.beforeToolCall(toolName, args),
            afterToolCall: (toolName, args, result) =>
              this.options.extensions!.afterToolCall(toolName, args, result),
          }
        : {}),
    });
    return [
      ...core,
      createTaskTool({ spawnSubagent: (req: SubagentRequest) => subagent(req), agents }),
    ];
  }

  refreshTools(): void {
    const tools: AgentTool[] = this.toolsFor(
      this.options.cwd,
      false,
      this.options.permissions,
    );
    const names = new Set(tools.map((tool) => tool.name));
    for (const tool of [
      ...(this.options.mcp?.getTools() ?? []),
      ...(this.options.extensions?.getTools() ?? []),
    ]) {
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      tools.push(tool);
    }
    this.options.permissions.setExtraTools(
      (this.options.extensions?.getTools() ?? []).map((tool) => tool.name),
    );
    this.agent.setTools(tools);
    this.systemPrompt = buildSystemPrompt({
      cwd: this.options.cwd,
      tools,
      contextFiles: this.resources.contextFiles,
      skills: this.resources.skills,
    });
  }

  private handleEvent(event: AgentEvent): Promise<void> | void {
    if (event.type === "message_end") {
      if (
        event.message.role === "user" ||
        event.message.role === "assistant" ||
        event.message.role === "toolResult"
      ) {
        // Message identity, not a synthetic key: distinct messages can share
        // a timestamp (or a provider can reuse a tool call id).
        if (this.persisted.has(event.message)) return;
        this.persisted.add(event.message);
        return this.manager.appendMessage(event.message).then(
          () => undefined,
          (error: unknown) => {
            this.options.onNotice?.(
              `Failed to save session: ${error instanceof Error ? error.message : String(error)}`,
              "error",
            );
          },
        );
      }
    }
    if (event.type === "turn_end") {
      void this.options.extensions?.emit({
        type: "turn_end",
        message: event.message,
        toolResults: event.toolResults,
      });
    } else if (event.type === "agent_end") {
      void this.options.extensions?.emit({ type: "agent_end", messages: event.messages });
    }
  }

  private async beforeToolCall(
    toolName: string,
    args: unknown,
  ): Promise<{ block?: boolean; reason?: string } | void> {
    const record =
      args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const extension = await this.options.extensions?.beforeToolCall(toolName, record);
    if (extension?.block) return extension;
    const permission = await this.options.permissions.check(toolName, record);
    if (!permission.allow) {
      return permission.reason !== undefined
        ? { block: true, reason: permission.reason }
        : { block: true };
    }
    return undefined;
  }

  /**
   * Non-vision models get a text placeholder instead of image references.
   * Pure projection: only transforms outbound LLM payloads when supportsImages
   * is explicitly false, keeping agent/persisted messages intact so switching
   * models restores attachments without emitting notices on status refreshes.
   */
  private projectForModel(messages: AgentMessage[]): AgentMessage[] {
    if (this.model.supportsImages !== false) return messages;
    return messages.map((message) => {
      if (message.role === "user" && message.images?.length) {
        const { images: _images, ...rest } = message;
        return { ...rest, content: `${rest.content}\n[图片已忽略：当前模型不支持图片]` };
      }
      if (
        message.role === "toolResult" &&
        message.content.some((block) => block.type === "image")
      ) {
        // Keep the text summary: the path and dimensions are still useful for
        // a model that can shell out to an OCR tool instead.
        return {
          ...message,
          content: message.content.map((block) =>
            block.type === "text"
              ? block
              : { type: "text" as const, text: "[图片已忽略：当前模型不支持图片]" },
          ),
        };
      }
      return message;
    });
  }

  private toLlmMessages(messages: AgentMessage[]): LlmContext["messages"] {
    return this.projectForModel(messages).map((message) =>
      message.role === "custom"
        ? {
            role: "user" as const,
            content: `[${message.customType}]\n${message.content}`,
            timestamp: message.timestamp,
          }
        : message,
    );
  }

  private notifyIgnoredImages(messages: AgentMessage[]): void {
    if (this.model.supportsImages !== false) return;
    let hasUnwarnedImages = false;
    for (const message of messages) {
      const hasImage =
        (message.role === "user" && Boolean(message.images?.length)) ||
        (message.role === "toolResult" &&
          message.content.some((block) => block.type === "image"));
      if (hasImage && !this.imageWarnedMessages.has(message)) {
        this.imageWarnedMessages.add(message);
        hasUnwarnedImages = true;
      }
    }
    if (hasUnwarnedImages) {
      this.options.onNotice?.("当前模型不支持图片，图片已忽略", "warn");
    }
  }

  private async prepareRequest(ctx: PrepareRequestContext): Promise<PrepareRequestResult> {
    this.resources = await this.options.resources.load();
    this.options.permissions.setReadOnlyRoots(this.resources.readOnlyRoots);
    this.systemPrompt = buildSystemPrompt({
      cwd: this.options.cwd,
      tools: ctx.tools,
      contextFiles: this.resources.contextFiles,
      skills: this.resources.skills,
    });
    const converted = this.toLlmMessages(ctx.messages);
    const llm: LlmContext = {
      systemPrompt: this.systemPrompt,
      messages: converted,
      tools: ctx.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    };
    const tokens = estimateContextTokens(llm);
    const reserve = this.options.config.compaction.reserveTokens;
    const keepRecentTokens = this.options.config.compaction.keepRecentTokens;
    if (
      shouldCompact(tokens, this.model, this.options.config.compaction) &&
      selectCut(this.manager.getBranch(), keepRecentTokens, { force: true }) > 0
    ) {
      this.options.onCompaction?.({ type: "start" });
      const apiKey = resolveApiKey(this.options.config, this.options.auth, this.model);
      const signal = (ctx as { signal?: AbortSignal }).signal;
      let result: Awaited<ReturnType<typeof compact>>;
      try {
        // The trigger above already decided; force so compact() does not
        // re-check with a different (messages-only) token accounting.
        result = await compact(this.manager, this.model, this.streamFn, {
          keepRecentTokens,
          reserveTokens: reserve,
          force: true,
          ...(apiKey ? { apiKey } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        this.options.onCompaction?.({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      if ("skipped" in result) {
        this.notifyIgnoredImages(ctx.messages);
        return { systemPrompt: this.systemPrompt };
      }
      const projection = buildProjection(this.manager);
      this.agent.replaceProjection(projection.messages);
      this.notifyIgnoredImages(projection.messages);
      this.options.onCompaction?.({
        type: "done",
        tokensBefore: tokens,
        tokensAfter: estimateContextTokens({
          systemPrompt: this.systemPrompt,
          messages: this.toLlmMessages(projection.messages),
          tools: llm.tools,
        }),
      });
      return {
        systemPrompt: this.systemPrompt,
        messages: projection.messages,
      };
    }
    this.notifyIgnoredImages(ctx.messages);
    return { systemPrompt: this.systemPrompt };
  }

  async prompt(text: string, images?: ImageAttachment[]): Promise<void> {
    await this.options.extensions?.emit({ type: "input", text });
    await this.agent.prompt(text, images);
  }

  steer(text: string, images?: ImageAttachment[]): void {
    this.agent.steer(text, images);
  }

  followUp(text: string, images?: ImageAttachment[]): void {
    this.agent.followUp(text, images);
  }

  abort(): void {
    this.agent.abort();
  }

  subscribe(listener: (event: AgentEvent) => void | Promise<void>): () => void {
    return this.agent.subscribe(listener);
  }

  /** Returns true when the conversation was compacted, false when skipped. */
  async compact(instructions?: string): Promise<boolean> {
    if (this.agent.state.isStreaming) {
      throw new Error("Cannot compact while running");
    }
    const apiKey = resolveApiKey(this.options.config, this.options.auth, this.model);
    const keepRecentTokens = this.options.config.compaction.keepRecentTokens;
    // Decide before announcing: a skipped compaction must not flash a
    // progress bar (same deterministic check compact() runs internally).
    if (selectCut(this.manager.getBranch(), keepRecentTokens, { force: true }) <= 0) {
      this.options.onNotice?.("Nothing to compact");
      return false;
    }
    const tokensBefore = this.getContextUsage().used;
    this.options.onCompaction?.({ type: "start" });
    let result: Awaited<ReturnType<typeof compact>>;
    try {
      result = await compact(this.manager, this.model, this.streamFn, {
        keepRecentTokens,
        reserveTokens: this.options.config.compaction.reserveTokens,
        force: true,
        ...(instructions ? { instructions } : {}),
        ...(apiKey ? { apiKey } : {}),
      });
    } catch (error) {
      this.options.onCompaction?.({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if ("skipped" in result) {
      this.options.onCompaction?.({
        type: "done",
        tokensBefore,
        tokensAfter: tokensBefore,
      });
      this.options.onNotice?.("Nothing to compact");
      return false;
    }
    const projection = buildProjection(this.manager);
    this.agent.replaceProjection(projection.messages);
    this.options.onCompaction?.({
      type: "done",
      tokensBefore,
      tokensAfter: this.getContextUsage().used,
    });
    return true;
  }

  async switchModel(model: Model): Promise<void> {
    if (this.agent.state.isStreaming) {
      throw new Error("Cannot switch model while running");
    }
    await this.manager.appendModelChange(model.ref ?? `${model.provider}/${model.id}`);
    this.model = model;
    this.imageWarnedMessages = new WeakSet<AgentMessage>();
    this.agent.setModel(model);
    this.agent.replaceProjection(buildProjection(this.manager).messages);
    this.refreshTools();
  }

  /**
   * Adopt reloaded resource files (agents/skills/prompts) without touching
   * extensions/MCP. The session holds a private snapshot, so a loader-side
   * reload alone never reaches the tools — this bridges it.
   */
  async reloadAgents(): Promise<void> {
    if (this.agent.state.isStreaming) throw new Error("Cannot reload while running");
    this.options.resources.reload();
    this.resources = await this.options.resources.load();
    this.options.permissions.setReadOnlyRoots(this.resources.readOnlyRoots);
    for (const warning of this.resources.agentWarnings) {
      this.options.onNotice?.(warning, "warn");
    }
    this.refreshTools();
  }

  async reload(): Promise<void> {
    if (this.agent.state.isStreaming) throw new Error("Cannot reload while running");
    this.options.resources.reload();
    await this.options.extensions?.reload();
    await this.options.mcp?.reload();
    this.resources = await this.options.resources.load();
    this.options.permissions.setReadOnlyRoots(this.resources.readOnlyRoots);
    for (const warning of this.resources.agentWarnings) {
      this.options.onNotice?.(warning, "warn");
    }
    this.refreshTools();
  }

  /**
   * Cumulative token usage over the whole session branch — not the current
   * projection, so calls summarized away by compaction still count.
   */
  getUsageStats(): UsageStats {
    const messages = this.manager
      .getBranch()
      .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    return summarizeUsage(messages);
  }

  getContextUsage(): { used: number; window: number } {
    const projection = buildProjection(this.manager).messages;
    const messages: LlmContext["messages"] = this.toLlmMessages(projection);
    const tools = this.agent.state.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    // No conversation yet: nothing has been sent to the model, so report 0
    // rather than the system-prompt/tooling overhead. Once messages exist the
    // full estimate (including that overhead) is shown, since every request
    // really does carry it.
    const used =
      messages.length === 0
        ? 0
        : estimateContextTokens({
            systemPrompt: this.systemPrompt,
            messages,
            tools,
          });
    return {
      used,
      window: this.model.contextWindow,
    };
  }

  getLastAssistantText(): string {
    const messages = this.agent.state.messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === "assistant") {
        return (message as AssistantMessage).content
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("");
      }
    }
    return "";
  }

  async dispose(): Promise<void> {
    this.agent.abort();
    await this.agent.waitForIdle();
    this.manager.dispose();
  }
}