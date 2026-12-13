import { describe, expect, it } from "vitest";
import { toolContentText, type ToolCallContent } from "@cletus/ai";
import { runToolCall } from "../src/tool-run.js";
import type { AgentTool, ToolExecutionContext } from "../src/types.js";

function makeCtx(signal = new AbortController().signal): ToolExecutionContext {
  return {
    cwd: "/tmp",
    toolCallId: "call_1",
    signal,
    onUpdate: () => {},
  };
}

describe("runToolCall", () => {
  it("fails immediately on call.parseError after beforeToolCall without calling execute (H24)", async () => {
    const order: string[] = [];
    let executed = false;
    const tool: AgentTool = {
      name: "read",
      description: "read",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        executed = true;
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    const call: ToolCallContent = {
      type: "toolCall",
      id: "call_1",
      name: "read",
      arguments: {},
      parseError: "Tool call arguments must be a JSON object, got array",
    };

    const allowed = await runToolCall(call, [tool], makeCtx(), {
      beforeToolCall: async () => {
        order.push("before");
      },
    });
    expect(order).toEqual(["before"]);
    expect(executed).toBe(false);
    expect(allowed.isError).toBe(true);
    expect(toolContentText(allowed.content)).toContain("got array");

    // A blocking permission hook still takes precedence over parseError.
    const blocked = await runToolCall(call, [tool], makeCtx(), {
      beforeToolCall: async () => ({ block: true, reason: "policy denied" }),
    });
    expect(executed).toBe(false);
    expect(blocked.isError).toBe(true);
    expect(toolContentText(blocked.content)).toContain("policy denied");
  });

  it("propagates signal to beforeToolCall and aborts before execute when signal aborts (H29)", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let executed = false;
    const tool: AgentTool = {
      name: "bash",
      description: "bash",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        executed = true;
        return { content: [{ type: "text", text: "ran" }] };
      },
    };
    const call: ToolCallContent = {
      type: "toolCall",
      id: "call_1",
      name: "bash",
      arguments: {},
    };

    // Signal aborts while inside beforeToolCall; execute() must not run.
    const result = await runToolCall(call, [tool], makeCtx(controller.signal), {
      beforeToolCall: async (_call, _args, signal) => {
        seenSignal = signal;
        controller.abort();
      },
    });
    expect(seenSignal).toBe(controller.signal);
    expect(executed).toBe(false);
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toContain("aborted");

    // Pre-aborted signal with no hooks also skips execute().
    const preAborted = await runToolCall(call, [tool], makeCtx(controller.signal));
    expect(executed).toBe(false);
    expect(preAborted.isError).toBe(true);
    expect(toolContentText(preAborted.content)).toContain("aborted");
  });

  it("handles unknown tools, afterToolCall patches, and ignores afterToolCall throws", async () => {
    const tool: AgentTool = {
      name: "echo",
      description: "echo",
      parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
      execute: async (params) => ({
        content: [{ type: "text", text: String(params["msg"]) }],
      }),
    };
    const missing = await runToolCall(
      { type: "toolCall", id: "c0", name: "nope", arguments: {} },
      [tool],
      makeCtx(),
    );
    expect(missing.isError).toBe(true);
    expect(toolContentText(missing.content)).toContain("Unknown tool");

    const patched = await runToolCall(
      { type: "toolCall", id: "c1", name: "echo", arguments: { msg: "hi" } },
      [tool],
      makeCtx(),
      {
        afterToolCall: async () => ({ terminate: true }),
      },
    );
    expect(patched.terminate).toBe(true);
    expect(toolContentText(patched.content)).toBe("hi");

    const surviving = await runToolCall(
      { type: "toolCall", id: "c2", name: "echo", arguments: { msg: "ok" } },
      [tool],
      makeCtx(),
      {
        afterToolCall: async () => {
          throw new Error("hook exploded");
        },
      },
    );
    expect(surviving.isError).toBeUndefined();
    expect(toolContentText(surviving.content)).toBe("ok");
  });
});
