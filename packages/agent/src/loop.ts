import {
  assistantMessage,
  emptyUsage,
  type AssistantContent,
  type AssistantMessage,
  type AssistantStreamEvent,
  type LlmContext,
  type Message,
  type Model,
  type ToolCallContent,
} from "@cletus/ai";
import { runToolCall } from "./tool-run.js";
import type {
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  PromptInput,
} from "./types.js";

export type Emit = (event: AgentEvent) => Promise<void>;

function userMessage(input: PromptInput): AgentMessage {
  return {
    role: "user",
    content: input.text,
    timestamp: Date.now(),
    ...(input.images?.length ? { images: input.images } : {}),
  };
}

async function emitMessage(emit: Emit, message: AgentMessage): Promise<void> {
  await emit({ type: "message_start", message });
  await emit({ type: "message_end", message });
}

function errorAssistant(model: Model, text: string): AssistantMessage {
  return assistantMessage(model, [], "error", emptyUsage(), text);
}

function contentFor(text: string, thinking: string): AssistantContent[] {
  const content: AssistantContent[] = [];
  if (text) content.push({ type: "text", text });
  if (thinking) content.push({ type: "thinking", thinking });
  return content;
}

async function consumeStream(
  stream: AsyncIterable<AssistantStreamEvent>,
  model: Model,
  emit: Emit,
  signal: AbortSignal,
): Promise<AssistantMessage> {
  let text = "";
  let thinking = "";
  const toolCalls = new Map<number, ToolCallContent>();
  const partial: AssistantMessage = assistantMessage(model, [], "stop");
  const rebuild = (): void => {
    partial.content = [
      ...contentFor(text, thinking),
      ...[...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call),
    ];
  };
  let started = false;
  const ensureStarted = async (message: AssistantMessage = partial): Promise<void> => {
    if (started) return;
    started = true;
    await emit({ type: "message_start", message });
  };
  let final: AssistantMessage | undefined;

  try {
    for await (const event of stream) {
      if (event.type === "start") {
        await ensureStarted(partial);
      } else if (event.type === "text_delta") {
        await ensureStarted(partial);
        text += event.delta;
        rebuild();
        await emit({
          type: "message_update",
          message: partial,
          delta: { type: "text", text: event.delta },
        });
      } else if (event.type === "thinking_delta") {
        await ensureStarted(partial);
        thinking += event.delta;
        rebuild();
        await emit({
          type: "message_update",
          message: partial,
          delta: { type: "thinking", text: event.delta },
        });
      } else if (event.type === "toolcall_start") {
        await ensureStarted(partial);
        toolCalls.set(event.index, {
          type: "toolCall",
          id: event.id,
          name: event.name,
          arguments: {},
        });
        rebuild();
        await emit({ type: "message_update", message: partial });
      } else if (event.type === "toolcall_delta") {
        await ensureStarted(partial);
        await emit({
          type: "message_update",
          message: partial,
          delta: { type: "toolcall", index: event.index, delta: event.delta },
        });
      } else if (event.type === "toolcall_end") {
        await ensureStarted(partial);
        toolCalls.set(event.index, event.toolCall);
        rebuild();
        await emit({ type: "message_update", message: partial });
      } else if (event.type === "done" || event.type === "error") {
        final = event.message;
      }
    }

    const result = final ?? assistantMessage(model, contentFor(text, thinking), "stop");
    await ensureStarted(result);
    await emit({ type: "message_end", message: result });
    return result;
  } catch (error) {
    const aborted =
      signal.aborted || (error instanceof Error && error.name === "AbortError");
    const result = assistantMessage(
      model,
      contentFor(text, thinking),
      aborted ? "aborted" : "error",
      emptyUsage(),
      aborted ? "Aborted" : error instanceof Error ? error.message : String(error),
    );
    await ensureStarted(result);
    await emit({ type: "message_end", message: result });
    return result;
  }
}

export async function runAgentLoop(
  prompts: PromptInput[],
  context: { systemPrompt: string; messages: AgentMessage[]; tools: AgentTool[] },
  config: AgentLoopConfig,
  emit: Emit,
  signal: AbortSignal,
): Promise<void> {
  let messages = [...context.messages];
  let systemPrompt = context.systemPrompt;
  let tools = context.tools;
  let model = config.model;
  const maxTurns = config.maxTurns ?? 100;
  const maxAutoContinues = config.maxAutoContinues ?? 0;
  // `turn` is the count within the current batch (reset by an auto-continue);
  // `totalTurns` is monotonic so progress displays never jump backwards.
  let turn = 0;
  let totalTurns = 0;
  let autoContinues = 0;

  const appendQueued = async (inputs: PromptInput[]): Promise<void> => {
    for (const input of inputs) {
      const message = userMessage(input);
      messages.push(message);
      await emitMessage(emit, message);
    }
  };

  await emit({ type: "agent_start" });

  await appendQueued(prompts);

  if (prompts.length === 0 && messages.length === 0) {
    await emit({ type: "agent_end", messages });
    return;
  }

  for (;;) {
    if (signal.aborted) {
      // Do not emit an unpaired turn_end or append a synthetic empty assistant
      // message before a turn has even started.
      break;
    }
    if (turn >= maxTurns) {
      // Nothing is appended to the transcript here: a synthetic message would
      // be persisted by the session and poison every later request with an
      // empty assistant turn. Report the limit and either continue with a
      // fresh batch of turns or stop on the last real message.
      if (autoContinues < maxAutoContinues) {
        autoContinues += 1;
        turn = 0;
        await emit({
          type: "turn_limit",
          turns: maxTurns,
          autoContinues,
          continuing: true,
        });
        continue;
      }
      await emit({
        type: "turn_limit",
        turns: maxTurns,
        autoContinues,
        continuing: false,
      });
      break;
    }

    turn += 1;
    totalTurns += 1;
    await emit({ type: "turn_start", turn: totalTurns });

    if (config.prepareRequest) {
      try {
        const prepared = await config.prepareRequest({
          systemPrompt,
          messages,
          tools,
          model,
          signal,
        });
        if (prepared?.systemPrompt !== undefined) systemPrompt = prepared.systemPrompt;
        if (prepared?.messages) messages = prepared.messages;
        if (prepared?.model) model = prepared.model;
      } catch (error) {
        const aborted =
          signal.aborted || (error instanceof Error && error.name === "AbortError");
        const failed = assistantMessage(
          model,
          [],
          aborted ? "aborted" : "error",
          emptyUsage(),
          aborted ? "Aborted" : error instanceof Error ? error.message : String(error),
        );
        messages.push(failed);
        await emitMessage(emit, failed);
        await emit({ type: "turn_end", message: failed, toolResults: [] });
        break;
      }
      if (signal.aborted) {
        const aborted = assistantMessage(model, [], "aborted", emptyUsage(), "Aborted");
        messages.push(aborted);
        await emitMessage(emit, aborted);
        await emit({ type: "turn_end", message: aborted, toolResults: [] });
        break;
      }
    }

    let stream: AsyncIterable<AssistantStreamEvent> | undefined;
    let setupError: AssistantMessage | undefined;
    try {
      const llmContext: LlmContext = {
        systemPrompt,
        messages: config.convertToLlm(messages),
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      };
      const apiKey = config.getApiKey?.(model);
      stream = config.streamFn(model, llmContext, {
        signal,
        ...(apiKey !== undefined ? { apiKey } : {}),
      });
    } catch (error) {
      const aborted =
        signal.aborted || (error instanceof Error && error.name === "AbortError");
      setupError = aborted
        ? assistantMessage(model, [], "aborted", emptyUsage(), "Aborted")
        : errorAssistant(model, error instanceof Error ? error.message : String(error));
      await emitMessage(emit, setupError);
    }

    const assistant =
      setupError ?? (await consumeStream(stream!, model, emit, signal));

    messages.push(assistant);

    const calls = assistant.content.filter(
      (block): block is ToolCallContent => block.type === "toolCall",
    );
    const failed = assistant.stopReason === "error" || assistant.stopReason === "aborted";
    const truncated = assistant.stopReason === "length" && calls.length > 0;
    const toolResults: Message[] = [];
    const recordResult = async (call: ToolCallContent, text: string): Promise<void> => {
      const message: Message = {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text }],
        isError: true,
        timestamp: Date.now(),
      };
      messages.push(message);
      toolResults.push(message);
      await emitMessage(emit, message);
    };

    let terminated = false;
    if (truncated) {
      for (const call of calls) {
        await recordResult(call, "Tool call truncated by max_tokens limit; not executed");
      }
    } else if (!failed) {
      for (const [index, call] of calls.entries()) {
        if (signal.aborted || terminated) {
          // Every tool call must be answered, or providers reject the next
          // request (tool_use without tool_result).
          for (const pending of calls.slice(index)) {
            await recordResult(pending, "Tool call cancelled");
          }
          break;
        }
        await emit({
          type: "tool_execution_start",
          toolCallId: call.id,
          toolName: call.name,
          args: call.arguments,
        });
        let toolCompleted = false;
        const result = await runToolCall(
          call,
          tools,
          {
            cwd: config.cwd ?? process.cwd(),
            toolCallId: call.id,
            signal,
            onUpdate: (partial) => {
              if (toolCompleted) return;
              // Fire-and-forget progress; Agent.emit isolates listener errors.
              void emit({
                type: "tool_execution_update",
                toolCallId: call.id,
                partial,
              }).catch(() => undefined);
            },
          },
          {
            ...(config.beforeToolCall
              ? {
                  beforeToolCall: async (toolCall, args, toolSignal) =>
                    config.beforeToolCall?.(toolCall, args, toolSignal),
                }
              : {}),
            ...(config.afterToolCall
              ? {
                  afterToolCall: async (toolCall, toolResult) =>
                    config.afterToolCall?.(toolCall, toolResult),
                }
              : {}),
          },
        );
        toolCompleted = true;
        await emit({
          type: "tool_execution_end",
          toolCallId: call.id,
          toolName: call.name,
          result,
        });
        const message: Message = {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          isError: result.isError ?? false,
          timestamp: Date.now(),
        };
        messages.push(message);
        toolResults.push(message);
        await emitMessage(emit, message);
        terminated = result.terminate === true;
      }
    } else {
      for (const call of calls) {
        await recordResult(call, "Tool call cancelled");
      }
    }

    await emit({ type: "turn_end", message: assistant, toolResults });

    if (failed || truncated || terminated || signal.aborted) break;

    const steering = config.drainSteering?.() ?? [];
    await appendQueued(steering);
    if (calls.length === 0 && steering.length === 0) {
      const followUp = config.drainFollowUp?.() ?? [];
      await appendQueued(followUp);
      if (followUp.length === 0) break;
    }
  }

  await emit({ type: "agent_end", messages });
}
