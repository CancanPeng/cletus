import { createServer, type Server } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssistantStreamEvent, Model } from "../src/types.js";
import { streamAnthropic } from "../src/anthropic.js";

const model: Model = {
  provider: "anthropic",
  id: "claude-test",
  baseUrl: "http://127.0.0.1:1",
  apiKeyEnv: "FAKE_ANTHROPIC_KEY",
  contextWindow: 200000,
  maxOutputTokens: 8192,
  supportsThinking: true,
};

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  });
  server = undefined;
});

function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  return new Promise((resolve) => {
    server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
}

async function collect(stream: AsyncIterable<AssistantStreamEvent>): Promise<AssistantStreamEvent[]> {
  const events: AssistantStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("streamAnthropic", () => {
  it("keeps thinking signatures and tool input", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const port = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          { type: "message_start", message: { usage: { input_tokens: 10 } } },
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
          { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read" } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } },
          { type: "content_block_stop", index: 1 },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
          { type: "message_stop" },
        ];
        for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
      });
    });
    model.baseUrl = `http://127.0.0.1:${port}`;
    const events = await collect(
      streamAnthropic(model, { systemPrompt: "s", messages: [], tools: [] }),
    );
    const done = events.find((event) => event.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.message.stopReason).toBe("toolUse");
      expect(done.message.content).toContainEqual({
        type: "thinking",
        thinking: "plan",
        signature: "sig",
      });
      expect(done.message.content).toContainEqual({
        type: "toolCall",
        id: "toolu_1",
        name: "read",
        arguments: { path: "a.txt" },
      });
      expect(done.message.usage.input).toBe(10);
      expect(done.message.usage.output).toBe(5);
    }
  });

  it("fails the stream on a mid-stream error event", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const port = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1 } } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`,
        );
        res.end();
      });
    });
    model.baseUrl = `http://127.0.0.1:${port}`;
    const events = await collect(
      streamAnthropic(model, { systemPrompt: "s", messages: [], tools: [] }),
    );
    expect(events.some((event) => event.type === "done")).toBe(false);
    const error = events.find((event) => event.type === "error");
    expect(error?.type).toBe("error");
    if (error?.type === "error") {
      expect(error.error).toContain("Overloaded");
      expect(error.message.stopReason).toBe("error");
    }
  });

  it("fails the stream when the connection ends without message_stop", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const port = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1 } } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "half" } })}\n\n`,
        );
        res.end();
      });
    });
    model.baseUrl = `http://127.0.0.1:${port}`;
    const events = await collect(
      streamAnthropic(model, { systemPrompt: "s", messages: [], tools: [] }),
    );
    const error = events.find((event) => event.type === "error");
    expect(error?.type).toBe("error");
    if (error?.type === "error") {
      expect(error.error).toContain("message_stop");
    }
  });

  it("serializes user images as base64 image blocks before text", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const dir = await mkdtemp(join(tmpdir(), "cletus-img-"));
    const imgPath = join(dir, "shot.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await writeFile(imgPath, bytes);
    let body: { messages: Array<{ content: unknown }> } | undefined;
    const port = await listen((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        body = JSON.parse(raw) as { messages: Array<{ content: unknown }> };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    const events = await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        {
          systemPrompt: "s",
          tools: [],
          messages: [
            {
              role: "user",
              content: "analyze",
              timestamp: 1,
              images: [{ mediaType: "image/png", path: imgPath }],
            },
          ],
        },
        { apiKey: "test" },
      ),
    );
    expect(events.some((event) => event.type === "done")).toBe(true);
    const content = body?.messages[0]?.content as unknown[];
    expect(content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") },
    });
    expect(content[1]).toEqual({ type: "text", text: "analyze" });
  });

  it("degrades missing image files to a text placeholder", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const missing = join(tmpdir(), "cletus-img-missing", "gone.png");
    let body: { messages: Array<{ content: unknown }> } | undefined;
    const port = await listen((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        body = JSON.parse(raw) as { messages: Array<{ content: unknown }> };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    const events = await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        {
          systemPrompt: "s",
          tools: [],
          messages: [
            {
              role: "user",
              content: "analyze",
              timestamp: 1,
              images: [{ mediaType: "image/png", path: missing }],
            },
          ],
        },
        { apiKey: "test" },
      ),
    );
    expect(events.some((event) => event.type === "done")).toBe(true);
    const content = body?.messages[0]?.content as unknown[];
    expect(content).toContainEqual({ type: "text", text: `[图片不可用: ${missing}]` });
    expect(content).toContainEqual({ type: "text", text: "analyze" });
  });

  it("sends image blocks inside tool_result", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const dir = await mkdtemp(join(tmpdir(), "cletus-tool-img-"));
    const imgPath = join(dir, "shot.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(imgPath, bytes);
    let body: { messages: Array<Record<string, unknown>> } | undefined;
    const port = await listen((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        body = JSON.parse(raw) as { messages: Array<Record<string, unknown>> };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        {
          systemPrompt: "s",
          tools: [],
          messages: [
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "read",
              content: [
                { type: "text", text: "shot.png \u2014 image/png" },
                { type: "image", mediaType: "image/png", path: imgPath },
              ],
              isError: false,
              timestamp: 1,
            },
          ],
        },
        { apiKey: "test" },
      ),
    );
    const blocks = body?.messages[0]?.["content"] as unknown[];
    expect(blocks[0]).toMatchObject({ type: "tool_result", tool_use_id: "call_1" });
    const inner = (blocks[0] as { content: unknown[] }).content;
    expect(inner[0]).toEqual({ type: "text", text: "shot.png \u2014 image/png" });
    expect(inner[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") },
    });
  });

  it("degrades a missing tool_result image to a text placeholder", async () => {
    process.env["FAKE_ANTHROPIC_KEY"] = "test";
    const missing = join(tmpdir(), "cletus-tool-img-missing", "gone.png");
    let body: { messages: Array<Record<string, unknown>> } | undefined;
    const port = await listen((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        body = JSON.parse(raw) as { messages: Array<Record<string, unknown>> };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        {
          systemPrompt: "s",
          tools: [],
          messages: [
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "read",
              content: [{ type: "image", mediaType: "image/png", path: missing }],
              isError: false,
              timestamp: 1,
            },
          ],
        },
        { apiKey: "test" },
      ),
    );
    const blocks = body?.messages[0]?.["content"] as unknown[];
    const inner = (blocks[0] as { content: unknown[] }).content;
    expect(inner).toEqual([{ type: "text", text: `[\u56fe\u7247\u4e0d\u53ef\u7528: ${missing}]` }]);
  });

  it("omits tools from payload when context.tools is empty and includes them when present (H21)", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const port = await listen((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        bodies.push(JSON.parse(raw) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    const base = { ...model, baseUrl: `http://127.0.0.1:${port}` };
    await collect(
      streamAnthropic(base, { systemPrompt: "s", messages: [], tools: [] }, { apiKey: "test" }),
    );
    await collect(
      streamAnthropic(
        base,
        {
          systemPrompt: "s",
          messages: [],
          tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
        },
        { apiKey: "test" },
      ),
    );
    expect("tools" in (bodies[0] ?? {})).toBe(false);
    expect(Array.isArray(bodies[1]?.["tools"])).toBe(true);
    expect((bodies[1]?.["tools"] as unknown[]).length).toBe(1);
  });

  it("never emits empty text blocks in user, assistant, or tool_result messages (H22)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cletus-h22-"));
    const imgPath = join(dir, "shot.png");
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    let body: { messages: Array<{ role: string; content: unknown[] }> } | undefined;
    const port = await listen((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        body = JSON.parse(raw) as { messages: Array<{ role: string; content: unknown[] }> };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        {
          systemPrompt: "s",
          tools: [],
          messages: [
            { role: "user", content: "", timestamp: 1 },
            {
              role: "assistant",
              content: [
                { type: "text", text: "" },
                { type: "toolCall", id: "t1", name: "bash", arguments: {} },
              ],
              provider: "anthropic",
              model: "claude-test",
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
              stopReason: "toolUse",
              timestamp: 2,
            },
            {
              role: "toolResult",
              toolCallId: "t1",
              toolName: "bash",
              content: [{ type: "text", text: "" }],
              isError: false,
              timestamp: 3,
            },
            {
              role: "assistant",
              content: [{ type: "toolCall", id: "t2", name: "read", arguments: {} }],
              provider: "anthropic",
              model: "claude-test",
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
              stopReason: "toolUse",
              timestamp: 4,
            },
            {
              role: "toolResult",
              toolCallId: "t2",
              toolName: "read",
              content: [
                { type: "text", text: "" },
                { type: "image", mediaType: "image/png", path: imgPath },
              ],
              isError: false,
              timestamp: 5,
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "seen" }],
              provider: "anthropic",
              model: "claude-test",
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
              stopReason: "stop",
              timestamp: 6,
            },
            {
              role: "user",
              content: "",
              images: [{ mediaType: "image/png", path: imgPath }],
              timestamp: 7,
            },
          ],
        },
        { apiKey: "test" },
      ),
    );
    const msgs = body?.messages ?? [];
    // Empty standalone user turn falls back to non-empty placeholder.
    expect(msgs[0]?.content).toEqual([{ type: "text", text: "(empty)" }]);
    // Assistant skips empty text block and keeps tool_use.
    expect(msgs[1]?.content).toEqual([{ type: "tool_use", id: "t1", name: "bash", input: {} }]);
    // Tool result with only empty text uses string content: "".
    expect(msgs[2]?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "t1",
      content: "",
      is_error: false,
    });
    // Tool result with empty text + image omits empty text block.
    const t2Content = (msgs[4]?.content[0] as { content: unknown[] }).content;
    expect(t2Content).toHaveLength(1);
    expect((t2Content[0] as { type: string }).type).toBe("image");
    // User with image and empty text omits empty text block.
    expect(msgs[6]?.content).toHaveLength(1);
    expect((msgs[6]?.content[0] as { type: string }).type).toBe("image");
  });

  it("preserves cache usage when message_delta has nulls and computes totalTokens in message_start and catch (H23)", async () => {
    let reqNum = 0;
    const port = await listen((req, res) => {
      reqNum += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (reqNum === 1) {
          const events = [
            {
              type: "message_start",
              message: {
                usage: {
                  input_tokens: 100,
                  cache_read_input_tokens: 40,
                  cache_creation_input_tokens: 10,
                },
              },
            },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: {
                input_tokens: 105,
                output_tokens: 25,
                cache_read_input_tokens: null,
                cache_creation_input_tokens: null,
              },
            },
            { type: "message_stop" },
          ];
          for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
          res.end();
        } else {
          res.write(
            `data: ${JSON.stringify({
              type: "message_start",
              message: {
                usage: {
                  input_tokens: 50,
                  cache_read_input_tokens: 20,
                  cache_creation_input_tokens: 5,
                },
              },
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ type: "error", error: { message: "mid-stream fail" } })}\n\n`,
          );
          res.end();
        }
      });
    });
    const base = { ...model, baseUrl: `http://127.0.0.1:${port}` };
    const doneEvents = await collect(
      streamAnthropic(base, { systemPrompt: "s", messages: [], tools: [] }, { apiKey: "test" }),
    );
    const done = doneEvents.find((event) => event.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.message.usage).toEqual({
        input: 105,
        output: 25,
        cacheRead: 40,
        cacheWrite: 10,
        totalTokens: 180,
      });
    }

    const errEvents = await collect(
      streamAnthropic(base, { systemPrompt: "s", messages: [], tools: [] }, { apiKey: "test" }),
    );
    const err = errEvents.find((event) => event.type === "error");
    expect(err?.type).toBe("error");
    if (err?.type === "error") {
      expect(err.message.usage.totalTokens).toBe(75);
    }
  });

  it("records parseError on non-object or malformed tool_use JSON instead of __raw (H24)", async () => {
    const port = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          { type: "message_start", message: { usage: { input_tokens: 1 } } },
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "a" } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "[1,2]" } },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t2", name: "b" } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"str"' } },
          { type: "content_block_stop", index: 1 },
          { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t3", name: "c" } },
          { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"x":' } },
          { type: "content_block_stop", index: 2 },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
          { type: "message_stop" },
        ];
        for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
      });
    });
    const events = await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        { systemPrompt: "s", messages: [], tools: [] },
        { apiKey: "test" },
      ),
    );
    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type !== "done") return;
    const calls = done.message.content.filter((b) => b.type === "toolCall");
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      if (call.type !== "toolCall") continue;
      expect(call.arguments).toEqual({});
      expect("__raw" in call.arguments).toBe(false);
      expect(call.parseError).toBeTruthy();
    }
    expect(calls[0]?.type === "toolCall" && calls[0].parseError).toContain("array");
    expect(calls[1]?.type === "toolCall" && calls[1].parseError).toContain("string");
    expect(calls[2]?.type === "toolCall" && calls[2].parseError).toContain("Invalid tool call JSON");
  });

  it("captures redacted_thinking blocks and replays them verbatim (H25)", async () => {
    let replayedBody: { messages: Array<{ role: string; content: unknown[] }> } | undefined;
    let reqNum = 0;
    const port = await listen((req, res) => {
      reqNum += 1;
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        if (reqNum === 2) {
          replayedBody = JSON.parse(raw) as { messages: Array<{ role: string; content: unknown[] }> };
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          { type: "message_start", message: { usage: { input_tokens: 1 } } },
          { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "opaque_blob_123" } },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "answer" } },
          { type: "content_block_stop", index: 1 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
          { type: "message_stop" },
        ];
        for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
      });
    });
    const base = { ...model, baseUrl: `http://127.0.0.1:${port}` };
    const first = await collect(
      streamAnthropic(base, { systemPrompt: "s", messages: [], tools: [] }, { apiKey: "test" }),
    );
    const done = first.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type !== "done") return;
    expect(done.message.content).toEqual([
      { type: "redacted_thinking", data: "opaque_blob_123" },
      { type: "text", text: "answer" },
    ]);

    await collect(
      streamAnthropic(
        base,
        {
          systemPrompt: "s",
          tools: [],
          messages: [
            { role: "user", content: "hi", timestamp: 1 },
            done.message,
            { role: "user", content: "follow up", timestamp: 2 },
          ],
        },
        { apiKey: "test" },
      ),
    );
    expect(replayedBody?.messages[1]?.content).toEqual([
      { type: "redacted_thinking", data: "opaque_blob_123" },
      { type: "text", text: "answer" },
    ]);
  });

  it("emits deltas for initial text/thinking, preserves initial signature & tool_use.input, and ignores non-object SSE JSON", async () => {
    const port = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: null\n\n");
        res.write("data: 123\n\n");
        res.write("data: [1,2,3]\n\n");
        const events = [
          { type: "message_start", message: { usage: { input_tokens: 1 } } },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "seed", signature: "sig_init" },
          },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "hello" } },
          { type: "content_block_stop", index: 1 },
          {
            type: "content_block_start",
            index: 2,
            content_block: { type: "tool_use", id: "tool_1", name: "read", input: { path: "init.txt" } },
          },
          { type: "content_block_stop", index: 2 },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
          { type: "message_stop" },
        ];
        for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
      });
    });
    const events = await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        { systemPrompt: "s", messages: [], tools: [] },
        { apiKey: "test" },
      ),
    );
    expect(events).toContainEqual({ type: "thinking_delta", delta: "seed" });
    expect(events).toContainEqual({ type: "text_delta", delta: "hello" });
    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type !== "done") return;
    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "seed", signature: "sig_init" },
      { type: "text", text: "hello" },
      { type: "toolCall", id: "tool_1", name: "read", arguments: { path: "init.txt" } },
    ]);
  });

  it("retries transient network errors and recovers (H26)", async () => {
    let attempts = 0;
    const port = await listen((req, res) => {
      attempts += 1;
      if (attempts === 1) {
        req.socket.destroy();
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    const events = await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        { systemPrompt: "s", messages: [], tools: [] },
        { apiKey: "test" },
      ),
    );
    expect(attempts).toBe(2);
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  it("fails with error (not aborted) on SSE idle timeout and aborts fetch on early consumer break (H26)", async () => {
    let serverClosed = false;
    let reqNum = 0;
    const port = await listen((req, res) => {
      reqNum += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"hi"}}\n\n');
        if (reqNum === 2) {
          res.on("close", () => {
            serverClosed = true;
          });
        }
        // Keep connection open without ending to trigger idle timeout / early close.
      });
    });
    const base = { ...model, baseUrl: `http://127.0.0.1:${port}` };

    const idleEvents = await collect(
      streamAnthropic(
        base,
        { systemPrompt: "s", messages: [], tools: [] },
        { apiKey: "test", idleTimeoutMs: 60 },
      ),
    );
    const err = idleEvents.find((e) => e.type === "error");
    expect(err?.type).toBe("error");
    if (err?.type === "error") {
      expect(err.message.stopReason).toBe("error");
      expect(err.error).toContain("timed out");
    }

    const stream = streamAnthropic(
      base,
      { systemPrompt: "s", messages: [], tools: [] },
      { apiKey: "test", idleTimeoutMs: 5_000 },
    );
    for await (const event of stream) {
      if (event.type === "text_delta") break;
    }
    const result = await stream.result();
    expect(result.stopReason).toBe("aborted");
    // Give the socket close event a brief tick to propagate on localhost.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(serverClosed).toBe(true);
  });

  it("retries connect/headers timeout and recovers when a subsequent attempt responds (H26)", async () => {
    let attempts = 0;
    const port = await listen((req, res) => {
      attempts += 1;
      req.resume();
      req.on("end", () => {
        if (attempts === 1) {
          // Intentionally never write headers to trigger timeoutMs.
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });
    const events = await collect(
      streamAnthropic(
        { ...model, baseUrl: `http://127.0.0.1:${port}` },
        { systemPrompt: "s", messages: [], tools: [] },
        { apiKey: "test", timeoutMs: 50 },
      ),
    );
    expect(attempts).toBe(2);
    expect(events.some((e) => e.type === "done")).toBe(true);
  });
});
