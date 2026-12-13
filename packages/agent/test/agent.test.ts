import { describe, expect, it } from "vitest";
import {
  AssistantEventStream,
  assistantMessage,
  toolContentText,
  type Model,
  type StreamFn,
} from "@cletus/ai";
import { Agent } from "../src/agent.js";
import type { AgentEvent, AgentTool } from "../src/types.js";

const model: Model = {
  provider: "openai",
  id: "fake",
  baseUrl: "http://localhost",
  contextWindow: 1000,
  maxOutputTokens: 100,
};

const okStream: StreamFn = () => {
  const stream = new AssistantEventStream();
  const message = assistantMessage(model, [{ type: "text", text: "ok" }], "stop");
  stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
  stream.end(message);
  return stream;
};

describe("Agent", () => {
  it("honors abort() issued before the first prompt without emitting synthetic messages or unpaired turn_end (H28)", async () => {
    let calls = 0;
    const events: AgentEvent[] = [];
    const agent = new Agent({
      model,
      streamFn: (m, ctx, opts) => {
        calls += 1;
        return okStream(m, ctx, opts);
      },
    });
    agent.subscribe((e) => {
      events.push(e);
    });
    agent.abort();
    await agent.prompt("hello");
    expect(calls).toBe(0);
    expect(events.some((e) => e.type === "turn_start")).toBe(false);
    expect(events.some((e) => e.type === "turn_end")).toBe(false);
    expect(agent.state.messages).toHaveLength(1);
    expect(agent.state.messages[0]?.role).toBe("user");
  });

  it("clears controller after a run so post-run idle abort() is honored by the next run", async () => {
    let calls = 0;
    const agent = new Agent({
      model,
      streamFn: (m, ctx, opts) => {
        calls += 1;
        return okStream(m, ctx, opts);
      },
    });
    await agent.prompt("first");
    expect(calls).toBe(1);

    // Abort while idle after run 1 must carry into run 2.
    agent.abort();
    await agent.prompt("second");
    expect(calls).toBe(1);

    // Run 3 runs normally once the pending abort has been consumed.
    await agent.prompt("third");
    expect(calls).toBe(2);
  });

  it("settles running and waitForIdle before dispatching agent_end so listeners can waitForIdle or prompt", async () => {
    let isStreamingDuringEnd: boolean | undefined;
    let waitForIdleResolved = false;
    let chained = false;
    let calls = 0;
    const agent = new Agent({
      model,
      streamFn: (m, ctx, opts) => {
        calls += 1;
        return okStream(m, ctx, opts);
      },
    });
    agent.subscribe(async (event) => {
      if (event.type !== "agent_end" || chained) return;
      chained = true;
      isStreamingDuringEnd = agent.state.isStreaming;
      await agent.waitForIdle();
      waitForIdleResolved = true;
      await agent.prompt("chained");
    });

    await agent.prompt("initial");
    expect(isStreamingDuringEnd).toBe(false);
    expect(waitForIdleResolved).toBe(true);
    expect(calls).toBe(2);
    expect(agent.state.isStreaming).toBe(false);
    expect(
      agent.state.messages.filter((m) => m.role === "user").map((m) => m.content),
    ).toEqual(["initial", "chained"]);
  });

  it("keeps queued steering when a run fails before draining", async () => {
    const failing: StreamFn = () => {
      throw new Error("boom");
    };
    const agent = new Agent({ model, streamFn: failing });
    agent.steer("queued steering");
    await expect(agent.prompt("hello")).resolves.toBeUndefined();
    expect(agent.queuedMessageCount).toBe(1);

    agent.setModel(model);
    const healthy = new Agent({ model, streamFn: okStream });
    healthy.steer("queued steering");
    await healthy.prompt("hello");
    expect(healthy.queuedMessageCount).toBe(0);
    expect(
      healthy.state.messages.some(
        (message) => message.role === "user" && message.content === "queued steering",
      ),
    ).toBe(true);
  });

  it("runs the permission gate even for malformed arguments and passes signal to hooks (H29)", async () => {
    let calls = 0;
    const gated: StreamFn = () => {
      calls += 1;
      const stream = new AssistantEventStream();
      const message =
        calls === 1
          ? assistantMessage(
              model,
              [{ type: "toolCall", id: "call_1", name: "write", arguments: { path: 42 } }],
              "toolUse",
            )
          : assistantMessage(model, [{ type: "text", text: "done" }], "stop");
      stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
      stream.end(message);
      return stream;
    };
    let gateCalls = 0;
    let executed = false;
    let seenBeforeSignal: AbortSignal | undefined;
    let seenPrepareSignal: AbortSignal | undefined;
    const tool: AgentTool = {
      name: "write",
      description: "write",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      execute: async () => {
        executed = true;
        return { content: [{ type: "text", text: "wrote" }] };
      },
    };
    const agent = new Agent({
      model,
      streamFn: gated,
      initialState: { tools: [tool] },
      prepareRequest: async (ctx) => {
        seenPrepareSignal = ctx.signal;
      },
      beforeToolCall: async (_call, _args, signal) => {
        gateCalls += 1;
        seenBeforeSignal = signal;
        return { block: true, reason: "denied" };
      },
    });
    await agent.prompt("go");
    expect(gateCalls).toBe(1);
    expect(executed).toBe(false);
    expect(seenPrepareSignal).toBeInstanceOf(AbortSignal);
    expect(seenBeforeSignal).toBe(seenPrepareSignal);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(1);
    expect(toolContentText(results[0]?.content ?? [])).toContain("denied");
  });

  it("does not expose internal arrays through state", async () => {
    const agent = new Agent({ model, streamFn: okStream });
    await agent.prompt("hello");
    const snapshot = agent.state.messages;
    snapshot.length = 0;
    expect(agent.state.messages.length).toBeGreaterThan(0);
  });
});
