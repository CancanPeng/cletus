import { describe, expect, it } from "vitest";
import { truncateHead, truncateTail } from "../src/tools/truncate.js";

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("truncate", () => {
  it("returns input unchanged when within line and byte limits", () => {
    const text = "line 1\nline 2\nline 3";
    expect(truncateHead(text, 10, 1000)).toEqual({
      text,
      truncated: false,
      omittedLines: 0,
    });
    expect(truncateTail(text, 10, 1000)).toEqual({
      text,
      truncated: false,
      omittedLines: 0,
    });
  });

  it("truncates multi-line text by maxLines from head and tail", () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    const head = truncateHead(text, 3, 50_000);
    expect(head.truncated).toBe(true);
    expect(head.omittedLines).toBe(7);
    expect(head.text).toBe("line 1\nline 2\nline 3\n[truncated: 7 lines omitted]");

    const tail = truncateTail(text, 3, 50_000);
    expect(tail.truncated).toBe(true);
    expect(tail.omittedLines).toBe(7);
    expect(tail.text).toBe("[truncated: 7 lines omitted]\nline 8\nline 9\nline 10");
  });

  it("slices single-line inputs exceeding 50KB instead of returning empty text", () => {
    const line = `${"A".repeat(25_000)}${"B".repeat(25_000)}${"C".repeat(25_000)}`;
    const head = truncateHead(line);
    expect(head.truncated).toBe(true);
    const headPayload = head.text.split("\n")[0] ?? "";
    expect(Buffer.byteLength(headPayload, "utf8")).toBe(50_000);
    expect(headPayload.startsWith("A".repeat(100))).toBe(true);
    expect(headPayload.endsWith("B".repeat(100))).toBe(true);
    expect(head.text).toContain("[truncated:");

    const tail = truncateTail(line);
    expect(tail.truncated).toBe(true);
    const tailParts = tail.text.split("\n");
    expect(tailParts[0]).toContain("[truncated:");
    const tailPayload = tailParts[1] ?? "";
    expect(Buffer.byteLength(tailPayload, "utf8")).toBe(50_000);
    expect(tailPayload.startsWith("B".repeat(100))).toBe(true);
    expect(tailPayload.endsWith("C".repeat(100))).toBe(true);
  });

  it("slices oversized edge line while reporting remaining omitted lines", () => {
    const huge = "x".repeat(200);
    const head = truncateHead(`${huge}\nsecond\nthird`, 100, 50);
    expect(head.truncated).toBe(true);
    expect(head.omittedLines).toBe(2);
    expect(head.text.split("\n")[0]).toBe("x".repeat(50));
    expect(head.text).toContain("2 lines omitted");

    const tail = truncateTail(`first\nsecond\n${huge}`, 100, 50);
    expect(tail.truncated).toBe(true);
    expect(tail.omittedLines).toBe(2);
    expect(tail.text.split("\n")[1]).toBe("x".repeat(50));
    expect(tail.text).toContain("2 lines omitted");
  });

  it("respects multibyte UTF-8 and emoji surrogate-pair boundaries on head and tail", () => {
    // 3-byte UTF-8 CJK characters: 300 bytes total
    const cjk = "你好".repeat(50);
    for (const limit of [1, 2, 3, 4, 5, 10, 50]) {
      const head = truncateHead(cjk, 10, limit);
      const headPayload = head.text.split("\n")[0] ?? "";
      expect(Buffer.byteLength(headPayload, "utf8")).toBeLessThanOrEqual(limit);
      expect(headPayload).not.toContain("\uFFFD");
      expect(hasUnpairedSurrogate(headPayload)).toBe(false);

      const tail = truncateTail(cjk, 10, limit);
      const tailPayload = tail.text.split("\n")[1] ?? "";
      expect(Buffer.byteLength(tailPayload, "utf8")).toBeLessThanOrEqual(limit);
      expect(tailPayload).not.toContain("\uFFFD");
      expect(hasUnpairedSurrogate(tailPayload)).toBe(false);
    }

    // 4-byte UTF-8 emojis (UTF-16 surrogate pairs) mixed with ASCII & CJK
    const emojis = "a😀你😁b😂".repeat(30);
    for (const limit of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 17, 50]) {
      const head = truncateHead(emojis, 10, limit);
      const headPayload = head.text.split("\n")[0] ?? "";
      expect(Buffer.byteLength(headPayload, "utf8")).toBeLessThanOrEqual(limit);
      expect(hasUnpairedSurrogate(headPayload)).toBe(false);

      const tail = truncateTail(emojis, 10, limit);
      const tailPayload = tail.text.split("\n")[1] ?? "";
      expect(Buffer.byteLength(tailPayload, "utf8")).toBeLessThanOrEqual(limit);
      expect(hasUnpairedSurrogate(tailPayload)).toBe(false);
    }
  });
});
