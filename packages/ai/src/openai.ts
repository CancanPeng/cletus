import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { AssistantEventStream } from "./event-stream.js";
import { parseSse } from "./sse.js";
import { parseRetryAfter, retryBackoffMs, sleep } from "./retry.js";
import { parseToolArguments } from "./tool-args.js";
import {
  assistantMessage,
  emptyUsage,
  type AssistantContent,
  type AssistantMessage,
  type ImageContent,
  type LlmContext,
  type Message,
  type Model,
  type StreamOptions,
  type StopReason,
  type TextContent,
  type ToolCallContent,
  type Usage,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

function resolveTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

type OpenAIToolCall = {
  id?: string;
  name: string;
  args: string;
  started: boolean;
  /** Argument text received before toolcall_start; flushed when it starts. */
  pending: string;
};

function apiKeyFor(model: Model, options?: StreamOptions): string {
  return options?.apiKey ?? (model.apiKeyEnv ? process.env[model.apiKeyEnv] : "") ?? "";
}

type NonToolMessage = Exclude<Message, { role: "toolResult" }>;

async function toOpenAIMessage(message: NonToolMessage): Promise<Record<string, unknown>> {
  if (message.role === "user") {
    if (!message.images?.length) return { role: "user", content: message.content };
    const parts: Array<Record<string, unknown>> = [{ type: "text", text: message.content }];
    for (const image of message.images) {
      try {
        const data = (await readFile(image.path)).toString("base64");
        parts.push({
          type: "image_url",
          image_url: { url: `data:${image.mediaType};base64,${data}` },
        });
      } catch {
        parts.push({ type: "text", text: `[图片不可用: ${image.path}]` });
      }
    }
    return { role: "user", content: parts };
  }
  if (message.role === "assistant") {
    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    const toolCalls = message.content
      .filter((b): b is ToolCallContent => b.type === "toolCall")
      .map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
    return {
      role: "assistant",
      // null content is only valid alongside tool_calls.
      content: text.length > 0 ? text : toolCalls.length > 0 ? null : "",
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
  }
  return { role: "system", content: message.content };
}

/**
 * Chat Completions tool messages carry strings only, so tool result images are
 * lifted into a synthetic user message. OpenAI requires every tool message of a
 * turn to sit contiguously after its assistant message, so images are buffered
 * and flushed only when the run of tool results ends.
 */
async function toOpenAIMessages(messages: Message[]): Promise<Array<Record<string, unknown>>> {
  const result: Array<Record<string, unknown>> = [];
  let pending: ImageContent[] = [];

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const images = pending;
    pending = [];
    const parts: Array<Record<string, unknown>> = [
      {
        type: "text",
        text: `↑ ${images.length} image(s) returned by tool calls: ${images
          .map((image) => basename(image.path))
          .join(", ")}`,
      },
    ];
    for (const image of images) {
      try {
        const data = (await readFile(image.path)).toString("base64");
        parts.push({
          type: "image_url",
          image_url: { url: `data:${image.mediaType};base64,${data}` },
        });
      } catch {
        parts.push({ type: "text", text: `[图片不可用: ${image.path}]` });
      }
    }
    result.push({ role: "user", content: parts });
  };

  for (const message of messages) {
    if (message.role === "toolResult") {
      // Text only: the images travel in the synthetic user message instead,
      // so a placeholder line here would duplicate them.
      const text = message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      result.push({ role: "tool", tool_call_id: message.toolCallId, content: text });
      pending.push(...message.content.filter((b): b is ImageContent => b.type === "image"));
      continue;
    }
    await flush();
    result.push(await toOpenAIMessage(message));
  }
  await flush();
  return result;
}

function mergeUsage(target: Usage, raw: Record<string, unknown>): void {
  const input = finiteNumber(raw["prompt_tokens"], target.input);
  const output = finiteNumber(raw["completion_tokens"], target.output);
  const total = finiteNumber(raw["total_tokens"], input + output);
  const details = raw["prompt_tokens_details"];
  const cached = isPlainObject(details)
    ? finiteNumber(details["cached_tokens"], target.cacheRead)
    : target.cacheRead;
  target.input = input;
  target.output = output;
  target.cacheRead = cached;
  target.totalTokens = total;
}

export function streamOpenAI(
  model: Model,
  context: LlmContext,
  options?: StreamOptions,
): AssistantEventStream {
  const streamController = new AbortController();
  const stream = new AssistantEventStream(() => streamController.abort());
  const key = apiKeyFor(model, options);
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

  const thinkingLevel = options?.thinkingLevel ?? model.thinkingLevel ?? "off";
  const body: Record<string, unknown> = {
    model: model.id,
    messages: [] as Array<Record<string, unknown>>,
    ...(context.tools.length > 0
      ? {
          tools: context.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        }
      : {}),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: options?.maxTokens ?? model.maxOutputTokens,
    ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(model.supportsThinking && thinkingLevel !== "off"
      ? { reasoning_effort: thinkingLevel }
      : {}),
  };

  const timeoutMs = resolveTimeout(options?.timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
  const idleTimeoutMs = resolveTimeout(options?.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  const baseSignal = options?.signal
    ? AbortSignal.any([options.signal, streamController.signal])
    : streamController.signal;

  void (async () => {
    const partial: AssistantMessage = assistantMessage(model, [], "stop");
    stream.push({ type: "start", partial });
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const calls = new Map<number, OpenAIToolCall>();
    const usage = emptyUsage();
    let finishReason: string | undefined;
    let idleTimedOut = false;

    try {
      body["messages"] = [
        { role: "system", content: context.systemPrompt },
        ...(await toOpenAIMessages(context.messages)),
      ];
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
          response = await fetch(`${model.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${key}`,
              "Content-Type": "application/json",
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
        let bodyText = "";
        try {
          bodyText = await response.text();
        } catch {
          bodyText = "";
        } finally {
          clearTimeout(connectTimer);
        }
        if (baseSignal.aborted) throw new DOMException("Aborted", "AbortError");
        lastError = `HTTP ${response.status}: ${bodyText.slice(0, 500)}`;
        const retryable =
          response.status === 408 || response.status === 429 || response.status >= 500;
        if (!retryable || attempt === 2) {
          throw new Error(lastError);
        }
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
          const streamError = json["error"];
          if (isPlainObject(streamError)) {
            const message = streamError["message"];
            throw new Error(
              `Provider stream error: ${typeof message === "string" ? message : JSON.stringify(streamError)}`,
            );
          }
          const rawUsage = json["usage"];
          if (isPlainObject(rawUsage)) {
            mergeUsage(usage, rawUsage);
          }
          const choices = json["choices"];
          if (!Array.isArray(choices) || choices.length === 0) continue;
          const rawChoice = choices[0];
          if (!isPlainObject(rawChoice)) continue;
          const choice = rawChoice;
          const delta = choice["delta"];
          if (isPlainObject(delta)) {
            const content = delta["content"];
            if (typeof content === "string" && content.length > 0) {
              textParts.push(content);
              stream.push({ type: "text_delta", delta: content });
            }
            const reasoning = delta["reasoning_content"] ?? delta["reasoning"];
            if (typeof reasoning === "string" && reasoning.length > 0) {
              thinkingParts.push(reasoning);
              stream.push({ type: "thinking_delta", delta: reasoning });
            }
            const toolCalls = delta["tool_calls"];
            if (Array.isArray(toolCalls)) {
              for (const rawCall of toolCalls) {
                if (!isPlainObject(rawCall)) continue;
                const index = Number(rawCall["index"] ?? 0);
                let entry = calls.get(index);
                if (!entry) {
                  entry = { name: "", args: "", started: false, pending: "" };
                  calls.set(index, entry);
                }
                const id = rawCall["id"];
                if (typeof id === "string" && id.length > 0) entry.id = id;
                const fn = rawCall["function"];
                if (isPlainObject(fn)) {
                  if (typeof fn["name"] === "string" && fn["name"].length > 0) {
                    entry.name = fn["name"];
                  }
                  if (typeof fn["arguments"] === "string" && fn["arguments"].length > 0) {
                    entry.args += fn["arguments"];
                    if (entry.started) {
                      stream.push({ type: "toolcall_delta", index, delta: fn["arguments"] });
                    } else {
                      entry.pending += fn["arguments"];
                    }
                  }
                }
                if (!entry.started && entry.id && entry.name) {
                  entry.started = true;
                  stream.push({
                    type: "toolcall_start",
                    index,
                    id: entry.id,
                    name: entry.name,
                  });
                  if (entry.pending) {
                    stream.push({ type: "toolcall_delta", index, delta: entry.pending });
                    entry.pending = "";
                  }
                }
              }
            }
          }
          if (typeof choice["finish_reason"] === "string") {
            finishReason = choice["finish_reason"];
          }
        }
      } finally {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
      }

      if (finishReason === undefined) {
        throw new Error("Provider stream ended without a finish reason");
      }

      const content: AssistantContent[] = [];
      if (textParts.length > 0) content.push({ type: "text", text: textParts.join("") });
      if (thinkingParts.length > 0) {
        content.push({ type: "thinking", thinking: thinkingParts.join("") });
      }
      const toolCalls: ToolCallContent[] = [];
      for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        const parsedArgs = parseToolArguments(call.args);
        const toolCall: ToolCallContent = {
          type: "toolCall",
          id: call.id ?? `call_${index}`,
          name: call.name || "unknown",
          arguments: parsedArgs.arguments,
          ...(parsedArgs.parseError !== undefined ? { parseError: parsedArgs.parseError } : {}),
        };
        toolCalls.push(toolCall);
        if (!call.started) {
          stream.push({ type: "toolcall_start", index, id: toolCall.id, name: toolCall.name });
          if (call.pending) {
            stream.push({ type: "toolcall_delta", index, delta: call.pending });
            call.pending = "";
          }
        }
        stream.push({ type: "toolcall_end", index, toolCall });
        content.push(toolCall);
      }

      const stopReason: StopReason =
        finishReason === "length"
          ? "length"
          : finishReason === "tool_calls" || toolCalls.length > 0
            ? "toolUse"
            : "stop";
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
      const joined = textParts.join("");
      if (joined.length > 0) content.push({ type: "text", text: joined });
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
