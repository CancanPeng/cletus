import { describe, expect, it } from "vitest";
import { parseSse, type SseEvent } from "../src/sse.js";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoded = chunks.map((chunk) => new TextEncoder().encode(chunk));
  return new ReadableStream({
    start(controller) {
      for (const chunk of encoded) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("parseSse", () => {
  it("parses events split across chunks and CRLF boundaries", async () => {
    const events = [];
    for await (const event of parseSse(
      streamOf(["event: x\r\nda", 'ta: {"a":1}\r\n\r', "\ndata: second\n\n"]),
    )) {
      events.push(event);
    }
    expect(events).toEqual([
      { event: "x", data: '{"a":1}' },
      { data: "second" },
    ]);
  });

  it("ignores comments and keeps [DONE] as data", async () => {
    const events = [];
    for await (const event of parseSse(streamOf([": ping\n\ndata: [DONE]\n\n"]))) {
      events.push(event);
    }
    expect(events).toEqual([{ data: "[DONE]" }]);
  });

  it("joins multi-line data fields", async () => {
    const events = [];
    for await (const event of parseSse(streamOf(["data: line1\ndata: line2\n\n"]))) {
      events.push(event);
    }
    expect(events).toEqual([{ data: "line1\nline2" }]);
  });

  it("flushes a final event without a trailing blank line", async () => {
    const events = [];
    for await (const event of parseSse(streamOf(["data: tail"]))) {
      events.push(event);
    }
    expect(events).toEqual([{ data: "tail" }]);
  });

  it("handles lone CR line terminators", async () => {
    const events = [];
    for await (const event of parseSse(streamOf(["data: one\r\rdata: two\r\r"]))) {
      events.push(event);
    }
    expect(events).toEqual([{ data: "one" }, { data: "two" }]);
  });

  it("does not split CRLF across chunk boundaries into a blank event separator (H20)", async () => {
    const events = [];
    for await (const event of parseSse(
      streamOf(["event: custom\r", "\ndata: line1\r", "\ndata: line2\r", "\n\r", "\n"]),
    )) {
      events.push(event);
    }
    expect(events).toEqual([{ event: "custom", data: "line1\nline2" }]);
  });

  it("drains a trailing lone CR at EOF (H20)", async () => {
    const events = [];
    for await (const event of parseSse(streamOf(["data: first\r", "\rdata: second\r"]))) {
      events.push(event);
    }
    expect(events).toEqual([{ data: "first" }, { data: "second" }]);
  });

  it("invokes onChunk and stops promptly when signal aborts", async () => {
    const controller = new AbortController();
    let chunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("data: first\n\n"));
      },
    });
    const received: SseEvent[] = [];
    await expect(async () => {
      for await (const event of parseSse(stream, {
        signal: controller.signal,
        onChunk: () => {
          chunks += 1;
        },
      })) {
        received.push(event);
        controller.abort(new Error("idle timeout"));
      }
    }).rejects.toThrow("idle timeout");
    expect(chunks).toBe(1);
    expect(received).toEqual([{ data: "first" }]);
  });
});