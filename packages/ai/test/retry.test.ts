import { describe, expect, it } from "vitest";
import { parseRetryAfter, retryBackoffMs, sleep } from "../src/retry.js";

describe("retryBackoffMs", () => {
  it("computes jittered exponential backoff and caps at 30s", () => {
    expect(retryBackoffMs(0, () => 0)).toBe(500);
    expect(retryBackoffMs(0, () => 1)).toBe(1000);
    expect(retryBackoffMs(1, () => 0)).toBe(1000);
    expect(retryBackoffMs(1, () => 1)).toBe(2000);
    expect(retryBackoffMs(2, () => 0.5)).toBe(3000);
    expect(retryBackoffMs(10, () => 1)).toBe(30_000);
    expect(retryBackoffMs(10, () => 0)).toBe(15_000);
  });
});

describe("parseRetryAfter", () => {
  it("falls back to jittered backoff for null, empty, and whitespace-only headers", () => {
    expect(parseRetryAfter(null, 0, () => 0.5)).toBe(750);
    expect(parseRetryAfter("", 0, () => 0.5)).toBe(750);
    expect(parseRetryAfter("   ", 0, () => 0.5)).toBe(750);
    expect(parseRetryAfter("\t\n  ", 1, () => 0.5)).toBe(1500);
    expect(parseRetryAfter("   ", 2, () => 1)).toBe(4000);
    // Regression H26: whitespace-only must never collapse to 0ms.
    expect(parseRetryAfter("   ", 0)).toBeGreaterThanOrEqual(500);
  });

  it("parses numeric seconds with trimming and bounds", () => {
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter(" 2.5 ")).toBe(2500);
    expect(parseRetryAfter("-5")).toBe(0);
    expect(parseRetryAfter("120")).toBe(30_000);
  });

  it("parses HTTP-date values and caps at 30s", () => {
    const soon = new Date(Date.now() + 5_000).toUTCString();
    const soonMs = parseRetryAfter(soon);
    expect(soonMs).toBeGreaterThan(0);
    expect(soonMs).toBeLessThanOrEqual(5_500);

    const far = new Date(Date.now() + 120_000).toUTCString();
    expect(parseRetryAfter(far)).toBe(30_000);

    const past = new Date(Date.now() - 10_000).toUTCString();
    expect(parseRetryAfter(past)).toBe(0);
  });

  it("falls back to attempt-based backoff for unparseable values", () => {
    expect(parseRetryAfter("not-a-date", 1, () => 1)).toBe(2000);
    expect(parseRetryAfter("Infinity", 2, () => 0)).toBe(2000);
  });
});

describe("sleep", () => {
  it("resolves immediately when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    await sleep(5_000, controller.signal);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("resolves early when signal aborts mid-sleep", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    await sleep(5_000, controller.signal);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
