import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type ToolResult,
} from "@cletus/agent";
import type { AssistantMessage, Message, Model, StreamFn, Usage } from "@cletus/ai";
import { PermissionPolicy } from "./permissions/policy.js";
import { builtinAgents, type AgentDefinition } from "./resources/agents.js";
import { createSubagentProgress } from "./subagent-progress.js";
import type { SubagentRequest } from "./tools/task.js";

const MAX_SUBAGENT_TURNS = 30;
const MAX_SUBAGENT_OUTPUT_CHARS = 8000;

function stripImagesForNonVision(messages: AgentMessage[]): Message[] {
  return messages.map((message): Message => {
    if (message.role === "custom") {
      return {
        role: "user",
        content: `[${message.customType}]\n${message.content}`,
        timestamp: message.timestamp,
      };
    }
    if (message.role === "user" && message.images?.length) {
      const { images: _images, ...rest } = message;
      return { ...rest, content: `${rest.content}\n[图片已忽略：当前模型不支持图片]` };
    }
    if (
      message.role === "toolResult" &&
      message.content.some((block) => block.type === "image")
    ) {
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

function truncateOutputTail(text: string, maxChars = MAX_SUBAGENT_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return `...\n${text.slice(start)}`;
}

export function createSubagentRunner(deps: {
  cwd: string;
  model: Model;
  streamFn: StreamFn;
  policy: PermissionPolicy;
  createTools: (
    cwd: string,
    extra: { excludeTask: boolean; policy: PermissionPolicy; model?: Model },
  ) => AgentTool[];
  buildSystemPrompt: (tools: AgentTool[], def: AgentDefinition) => string;
  getApiKey?: (model: Model) => string | undefined;
  agents?: AgentDefinition[];
  resolveModel?: (ref: string) => Model;
  beforeToolCall?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ block?: boolean; reason?: string } | void>;
  afterToolCall?: (
    toolName: string,
    args: Record<string, unknown>,
    result: ToolResult,
  ) => Promise<void>;
}): (req: SubagentRequest) => Promise<ToolResult> {
  return async (req: SubagentRequest): Promise<ToolResult> => {
    if (req.signal?.aborted) {
      return {
        isError: true,
        content: [{ type: "text", text: "Subagent aborted" }],
      };
    }
    const agents = deps.agents ?? builtinAgents();
    const typeName = req.subagentType ?? "general-purpose";
    const def = agents.find((a) => a.name === typeName);
    if (!def) {
      const available = agents.map((a) => a.name).join(", ");
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: available
              ? `Unknown or disabled subagent type: ${typeName}. Available types: ${available}`
              : `Unknown or disabled subagent type: ${typeName}. No subagent types are available.`,
          },
        ],
      };
    }
    let childModel = deps.model;
    if (def.model) {
      try {
        childModel = deps.resolveModel ? deps.resolveModel(def.model) : deps.model;
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Agent ${def.name} references an unresolvable model "${def.model}": ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
    // B-plan inheritance: a static snapshot of the parent's grants at spawn.
    // The snapshot is authoritative (allowWrite/yolo/roots come from it);
    // the child stays non-interactive and later parent grants do not reach it.
    const policy = new PermissionPolicy({
      cwd: deps.cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: deps.policy.snapshot(),
      readOnly: def.readOnly === true,
    });
    const allTools = deps.createTools(deps.cwd, { excludeTask: true, policy, model: childModel });
    const tools = def.tools ? allTools.filter((tool) => def.tools!.includes(tool.name)) : allTools;
    const systemPrompt = `${deps.buildSystemPrompt(tools, def)}\n\n<subagent>\nYou are a subagent. Work independently, do not ask questions, and finish with a concise report of findings and changes.\n</subagent>`;
    const agent = new Agent({
      model: childModel,
      streamFn: deps.streamFn,
      cwd: deps.cwd,
      initialState: { systemPrompt, tools, messages: [] },
      // A subagent is non-interactive: it cannot ask to continue, so it gets
      // a hard cap with no auto-continue batches.
      maxTurns: MAX_SUBAGENT_TURNS,
      maxAutoContinues: 0,
      ...(childModel.supportsImages === false ? { convertToLlm: stripImagesForNonVision } : {}),
      // Subagents are non-interactive: run extension guardrails first, then
      // enforce the same permission model (writes/commands denied unless yolo
      // or allowlisted).
      beforeToolCall: async (call, args) => {
        const record =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
        const extension = await deps.beforeToolCall?.(call.name, record);
        if (extension?.block) return extension;
        const permission = await policy.check(call.name, record);
        if (!permission.allow) {
          return permission.reason !== undefined
            ? { block: true, reason: permission.reason }
            : { block: true };
        }
        return undefined;
      },
      ...(deps.afterToolCall
        ? {
            afterToolCall: async (call, result) => {
              await deps.afterToolCall!(call.name, call.arguments, result);
            },
          }
        : {}),
      ...(deps.getApiKey ? { getApiKey: deps.getApiKey } : {}),
    });

    const texts: string[] = [];
    const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    let turns = 0;
    let lastAssistant: AssistantMessage | undefined;
    let hitTurnLimit = false;
    let turnLimitTurns = 0;
    // Per-request state: concurrent tasks share this runner but must not
    // mix progress streams.
    const progress = createSubagentProgress(MAX_SUBAGENT_TURNS, def.name);
    const unsubscribe = agent.subscribe((event: AgentEvent) => {
      const progressText = progress.handle(event);
      if (progressText !== undefined) req.onProgress?.(progressText);
      if (event.type === "turn_limit" && !event.continuing) {
        hitTurnLimit = true;
        turnLimitTurns = event.turns;
      }
      if (event.type === "turn_end") {
        turns += 1;
        const message = event.message;
        lastAssistant = message;
        usage.input += message.usage.input;
        usage.output += message.usage.output;
        usage.cacheRead += message.usage.cacheRead;
        usage.cacheWrite += message.usage.cacheWrite;
        usage.totalTokens += message.usage.totalTokens;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        const assistant = event.message as AssistantMessage;
        lastAssistant = assistant;
        const text = assistant.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("");
        if (text.trim()) texts.push(text);
      }
    });

    const onAbort = (): void => agent.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    let hasCaughtError = false;
    let caughtError: unknown;
    try {
      await agent.prompt(req.prompt);
    } catch (error) {
      hasCaughtError = true;
      caughtError = error;
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
    }

    const details = {
      turns,
      usage,
      subagentType: def.name,
      model: childModel.ref ?? childModel.id,
    };
    const truncatedOutput = truncateOutputTail(texts.join("\n").trim());

    if (hasCaughtError) {
      const reason = caughtError instanceof Error ? caughtError.message : String(caughtError);
      const prefix = req.signal?.aborted
        ? reason && reason.toLowerCase() !== "aborted"
          ? `Subagent aborted: ${reason}`
          : "Subagent aborted"
        : `Subagent error: ${reason || "Unknown error"}`;
      const text = truncatedOutput ? `${prefix}\n\n${truncatedOutput}` : prefix;
      return {
        isError: true,
        content: [{ type: "text", text }],
        details,
      };
    }

    if (lastAssistant?.stopReason === "aborted") {
      const detail = lastAssistant.errorMessage?.trim();
      const prefix =
        detail && detail.toLowerCase() !== "aborted"
          ? `Subagent aborted: ${detail}`
          : "Subagent aborted";
      const text = truncatedOutput ? `${prefix}\n\n${truncatedOutput}` : prefix;
      return {
        isError: true,
        content: [{ type: "text", text }],
        details,
      };
    }

    if (lastAssistant?.stopReason === "error") {
      const rawDetail = lastAssistant.errorMessage?.trim();
      const prefix = req.signal?.aborted
        ? rawDetail && rawDetail.toLowerCase() !== "aborted"
          ? `Subagent aborted: ${rawDetail}`
          : "Subagent aborted"
        : `Subagent error: ${rawDetail || "Unknown error"}`;
      const text = truncatedOutput ? `${prefix}\n\n${truncatedOutput}` : prefix;
      return {
        isError: true,
        content: [{ type: "text", text }],
        details,
      };
    }

    if (req.signal?.aborted) {
      const text = truncatedOutput
        ? `Subagent aborted\n\n${truncatedOutput}`
        : "Subagent aborted";
      return {
        isError: true,
        content: [{ type: "text", text }],
        details,
      };
    }

    if (hitTurnLimit || lastAssistant?.stopReason === "maxTurns") {
      const limitNotice = `[Subagent stopped: reached the ${turnLimitTurns || MAX_SUBAGENT_TURNS}-turn limit before finishing]`;
      const text = truncatedOutput ? `${truncatedOutput}\n\n${limitNotice}` : limitNotice;
      return {
        content: [{ type: "text", text }],
        details,
      };
    }

    const output = truncatedOutput || "Subagent produced no output";
    return {
      content: [{ type: "text", text: output }],
      details,
    };
  };
}