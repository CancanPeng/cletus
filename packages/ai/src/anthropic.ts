import { readFile } from "node:fs/promises";
import { AssistantEventStream } from "./event-stream.js";
import { parseSse } from "./sse.js";
import { parseRetryAfter, retryBackoffMs, sleep } from "./retry.js";
import { parseToolArguments } from "./tool-args.js";
import {
  assistantMessage,
  emptyUsage,
  type AssistantContent,
  type LlmContext,
  type Message,
  type Model,
  type StreamOptions,
  type StopReason,
  type ToolCallContent,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

function resolveTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type Block =
  | { kind: "text"; index: number; text: string }
  | { kind: "thinking"; index: number; thinking: string; signature: string }
  | { kind: "redacted_thinking"; index: number; data: string }
  | {
      kind: "toolCall";
      index: number;
      id: string;
      name: string;
      args: string;
      initialInput?: Record<string, unknown>;
      toolCall?: ToolCallContent;
    };

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

async function toAnthropicMessages(messages: Message[]): Promise<Array<Record<string, unknown>>> {
  const result: Array<Record<string, unknown>> = [];
  const append = (role: "user" | "assistant", block: Record<string, unknown>): void => {
    const last = result[result.length - 1];
    if (last && last["role"] === role && Array.isArray(last["content"])) {
      (last["content"] as unknown[]).push(block);
    } else {
      result.push({ role, content: [block] });
    }
  };

  for (const message of messages) {
    if (message.role === "user" || message.role === "system") {
      let added = false;
      if (message.role === "user" && message.images?.length) {
        for (const image of message.images) {
          try {
            const data = (await readFile(image.path)).toString("base64");
            append("user", {
              type: "image",
              source: { type: "base64", media_type: image.mediaType, data },
            });
            added = true;
          } catch {
            append("user", { type: "text", text: `[图片不可用: ${image.path}]` });
            added = true;
          }
        }
      }
      if (message.content.length > 0) {
        append("user", { type: "text", text: message.content });
      } else if (!added && result[result.length - 1]?.["role"] !== "user") {
        // Anthropic rejects empty text blocks; emit a non-empty placeholder only
        // when the user turn would otherwise have zero content blocks.
        append("user", { type: "text", text: "(empty)" });
      }
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text") {
          if (block.text.length > 0) {
            append("assistant", { type: "text", text: block.text });
          }
        } else if (block.type === "thinking" && block.signature) {
          append("assistant", {
            type: "thinking",
            thinking: block.thinking,
            signature: block.signature,
          });
        } else if (block.type === "redacted_thinking") {
          append("assistant", {
            type: "redacted_thinking",
            data: block.data,
          });
        } else if (block.type === "toolCall") {
          append("assistant", {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.arguments,
          });
        }
      }
    } else if (message.role === "toolResult") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const block of message.content) {
        if (block.type === "text") {
          if (block.text.length > 0) {
            blocks.push({ type: "text", text: block.text });
          }
          continue;
        }
        try {
          const data = (await readFile(block.path)).toString("base64");
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: block.mediaType, data },
          });
        } catch {
          blocks.push({ type: "text", text: `[图片不可用: ${block.path}]` });
        }
      }
      append("user", {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: blocks.length > 0 ? blocks : "",
        is_error: message.isError,
      });
    }
  }
  return result;
}

export function streamAnthropic(
  model: Model,
  context: LlmContext,
  options?: StreamOptions,
): AssistantEventStream {
  const streamController = new AbortController();
  const stream = new AssistantEventStream(() => streamController.abort());
  const key = options?.apiKey ?? (model.apiKeyEnv ? process.env[model.apiKeyEnv] : "") ?? "";
  if (!key) {
    const message = assistantMessage(
      model,
      [],
      "error",
      emptyUsage(),
      `Missing API key for ${model.provider}/${model.id}; set ${model.apiKeyEnv ?? "an API key env"} or run cletus import-pi`,
    );
    stream.fail(message, message.errorMessage ?? "Missing API key");
    return stream;
  }

  let maxTokens = options?.maxTokens ?? model.maxOutputTokens;
  let thinkingBudget = 0;
  const level = options?.thinkingLevel ?? model.thinkingLevel ?? "off";
  if (level !== "off" && model.supportsThinking) {
    const base = level === "low" ? 1024 : level === "medium" ? 4096 : 8192;
    thinkingBudget = Math.min(base, maxTokens - 1024);
    if (thinkingBudget < 1024) thinkingBudget = 0;
    else maxTokens = Math.max(maxTokens, thinkingBudget + 1024);
  }

  const body: Record<string, unknown> = {
    model: model.id,
    max_tokens: maxTokens,
    system: context.systemPrompt,
    messages: [],
    ...(context.tools.length > 0
      ? {
          tools: context.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
          })),
        }
      : {}),
    stream: true,
  };
  if (thinkingBudget > 0) {
    body["thinking"] = { type: "enabled", budget_tokens: thinkingBudget };
  }
  // Anthropic requires temperature=1 while thinking is enabled.
  if (options?.temperature !== undefined && thinkingBudget === 0) {
    body["temperature"] = options.temperature;
  }

  const timeoutMs = resolveTimeout(options?.timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
  const idleTimeoutMs = resolveTimeout(options?.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  const baseSignal = options?.signal
    ? AbortSignal.any([options.signal, streamController.signal])
    : streamController.signal;

  void (async () => {
    const partial = assistantMessage(model, [], "stop");
    stream.push({ type: "start", partial });
    const blocks: Block[] = [];
    const usage = emptyUsage();
    let stopReason: StopReason = "stop";
    let sawMessageStop = false;
    let idleTimedOut = false;

    try {
      body["messages"] = await toAnthropicMessages(context.messages);
      let response: Response | undefined;
      let idleController = new AbortController();
      let lastError = "";
      for (let attempt = 0; attempt <= 2; attempt += 1) {
        if (baseSignal.aborted) throw new DOMException("Aborted", "AbortError");
        const attemptController = new AbortController();
        idleController = new AbortController();
        let connectTimedOut = false;
        const connectTimer = setTimeout(() => {
          connectTimedOut = true;
          attemptController.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        const fetchSignal = AbortSignal.any([
          baseSignal,
          attemptController.signal,
          idleController.signal,
        ]);
        try {
          response = await fetch(`${model.baseUrl.replace(/\/$/, "")}/v1/messages`, {
            method: "POST",
            headers: {
              "x-api-key": key,
              "anthropic-version": "2023-06-01",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
            signal: fetchSignal,
          });
        } catch (error) {
          clearTimeout(connectTimer);
          if (baseSignal.aborted) throw error;
          lastError = connectTimedOut
            ? `Request timed out after ${timeoutMs}ms`
            : error instanceof Error
              ? error.message
              : String(error);
          if (attempt === 2) throw new Error(lastError);
          await sleep(retryBackoffMs(attempt), baseSignal);
          continue;
        }
        if (response.ok) {
          clearTimeout(connectTimer);
          break;
        }
        let text = "";
        try {
          text = await response.text();
        } catch {
          text = "";
        } finally {
          clearTimeout(connectTimer);
        }
        if (baseSignal.aborted) throw new DOMException("Aborted", "AbortError");
        lastError = `HTTP ${response.status}: ${text.slice(0, 500)}`;
        const retryable =
          response.status === 408 || response.status === 429 || response.status >= 500;
        if (!retryable || attempt === 2) throw new Error(lastError);
        await sleep(parseRetryAfter(response.headers.get("retry-after"), attempt), baseSignal);
      }
      if (!response?.ok || !response.body) throw new Error(lastError || "Empty response body");

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const resetIdle = (): void => {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          idleController.abort(new Error(`Stream timed out after ${idleTimeoutMs}ms of inactivity`));
        }, idleTimeoutMs);
      };
      resetIdle();
      const readSignal = AbortSignal.any([baseSignal, idleController.signal]);
      try {
        for await (const event of parseSse(response.body, {
          signal: readSignal,
          onChunk: resetIdle,
        })) {
          if (event.data === "[DONE]") break;
          let parsed: unknown;
          try {
            parsed = JSON.parse(event.data);
          } catch {
            continue;
          }
          if (!isPlainObject(parsed)) continue;
          const json = parsed;
          const type = json["type"];
          if (type === "message_start") {
            const message = json["message"];
            if (isPlainObject(message)) {
              const msgUsage = message["usage"];
              if (isPlainObject(msgUsage)) {
                usage.input = finite(msgUsage["input_tokens"], usage.input);
                usage.output = finite(msgUsage["output_tokens"], usage.output);
                usage.cacheRead = finite(msgUsage["cache_read_input_tokens"], usage.cacheRead);
                usage.cacheWrite = finite(
                  msgUsage["cache_creation_input_tokens"],
                  usage.cacheWrite,
                );
                usage.totalTokens =
                  usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
              }
            }
          } else if (type === "content_block_start") {
            const index = Number(json["index"] ?? 0);
            const block = json["content_block"];
            if (!isPlainObject(block)) continue;
            const blockType = block["type"];
            if (blockType === "text") {
              const initialText = typeof block["text"] === "string" ? block["text"] : "";
              blocks.push({ kind: "text", index, text: initialText });
              if (initialText) stream.push({ type: "text_delta", delta: initialText });
            } else if (blockType === "thinking") {
              const initialThinking =
                typeof block["thinking"] === "string" ? block["thinking"] : "";
              const initialSignature =
                typeof block["signature"] === "string" ? block["signature"] : "";
              blocks.push({
                kind: "thinking",
                index,
                thinking: initialThinking,
                signature: initialSignature,
              });
              if (initialThinking) stream.push({ type: "thinking_delta", delta: initialThinking });
            } else if (blockType === "redacted_thinking") {
              const data = typeof block["data"] === "string" ? block["data"] : "";
              blocks.push({ kind: "redacted_thinking", index, data });
            } else if (blockType === "tool_use") {
              const id = String(block["id"] ?? `tool_${index}`);
              const name = String(block["name"] ?? "unknown");
              const rawInput = block["input"];
              const initialInput =
                isPlainObject(rawInput) && Object.keys(rawInput).length > 0
                  ? { ...rawInput }
                  : undefined;
              blocks.push({
                kind: "toolCall",
                index,
                id,
                name,
                args: "",
                ...(initialInput !== undefined ? { initialInput } : {}),
              });
              stream.push({ type: "toolcall_start", index, id, name });
            }
          } else if (type === "content_block_delta") {
            const index = Number(json["index"] ?? 0);
            const delta = json["delta"];
            if (!isPlainObject(delta)) continue;
            const deltaType = delta["type"];
            const block = blocks.find((b) => b.index === index);
            if (deltaType === "text_delta") {
              const text = String(delta["text"] ?? "");
              if (block?.kind === "text") block.text += text;
              if (text) stream.push({ type: "text_delta", delta: text });
            } else if (deltaType === "thinking_delta") {
              const text = String(delta["thinking"] ?? "");
              if (block?.kind === "thinking") block.thinking += text;
              if (text) stream.push({ type: "thinking_delta", delta: text });
            } else if (deltaType === "signature_delta") {
              const signature = String(delta["signature"] ?? "");
              if (block?.kind === "thinking") block.signature += signature;
            } else if (deltaType === "input_json_delta") {
              const partialJson = String(delta["partial_json"] ?? "");
              if (block?.kind === "toolCall") block.args += partialJson;
              if (partialJson) stream.push({ type: "toolcall_delta", index, delta: partialJson });
            }
          } else if (type === "content_block_stop") {
            const index = Number(json["index"] ?? 0);
            const block = blocks.find((b) => b.index === index);
            if (block?.kind === "toolCall") {
              const parsedArgs = parseToolArguments(block.args, block.initialInput);
              block.toolCall = {
                type: "toolCall",
                id: block.id,
                name: block.name,
                arguments: parsedArgs.arguments,
                ...(parsedArgs.parseError !== undefined
                  ? { parseError: parsedArgs.parseError }
                  : {}),
              };
              stream.push({ type: "toolcall_end", index, toolCall: block.toolCall });
            }
          } else if (type === "message_delta") {
            const delta = json["delta"];
            if (isPlainObject(delta)) {
              const reason = delta["stop_reason"];
              if (reason === "end_turn") stopReason = "stop";
              else if (reason === "max_tokens") stopReason = "length";
              else if (reason === "tool_use") stopReason = "toolUse";
              else if (reason === "refusal") stopReason = "stop";
            }
            const rawUsage = json["usage"];
            if (isPlainObject(rawUsage)) {
              usage.input = finite(rawUsage["input_tokens"], usage.input);
              usage.output = finite(rawUsage["output_tokens"], usage.output);
              usage.cacheRead = finite(rawUsage["cache_read_input_tokens"], usage.cacheRead);
              usage.cacheWrite = finite(
                rawUsage["cache_creation_input_tokens"],
                usage.cacheWrite,
              );
            }
            usage.totalTokens =
              usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
          } else if (type === "message_stop") {
            sawMessageStop = true;
          } else if (type === "error") {
            const err = json["error"];
            const message = isPlainObject(err) ? err["message"] : undefined;
            throw new Error(
              `Provider stream error: ${typeof message === "string" ? message : JSON.stringify(err ?? json)}`,
            );
          }
        }
      } finally {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
      }

      const content: AssistantContent[] = [];
      for (const block of blocks) {
        if (block.kind === "text") {
          if (block.text) content.push({ type: "text", text: block.text });
        } else if (block.kind === "thinking") {
          if (block.thinking) {
            const thinking: AssistantContent = {
              type: "thinking",
              thinking: block.thinking,
            };
            if (block.signature) thinking.signature = block.signature;
            content.push(thinking);
          }
        } else if (block.kind === "redacted_thinking") {
          content.push({ type: "redacted_thinking", data: block.data });
        } else if (block.toolCall) {
          content.push(block.toolCall);
        }
      }
      if (!sawMessageStop) {
        throw new Error("Provider stream ended without message_stop");
      }
      usage.totalTokens =
        usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      const final = assistantMessage(model, content, stopReason, usage);
      stream.end(final);
    } catch (error) {
      const aborted =
        !idleTimedOut &&
        (baseSignal.aborted || (error instanceof Error && error.name === "AbortError"));
      const text = aborted
        ? "Aborted"
        : idleTimedOut
          ? `Stream timed out after ${idleTimeoutMs}ms of inactivity`
          : error instanceof Error
            ? error.message
            : String(error);
      const content: AssistantContent[] = [];
      for (const block of blocks) {
        if (block.kind === "text" && block.text) content.push({ type: "text", text: block.text });
        if (block.kind === "toolCall" && block.toolCall) content.push(block.toolCall);
      }
      usage.totalTokens =
        usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      const final = assistantMessage(
        model,
        content,
        aborted ? "aborted" : "error",
        usage,
        text,
      );
      stream.fail(final, text);
    }
  })();

  return stream;
}
