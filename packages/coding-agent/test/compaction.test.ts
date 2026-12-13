import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssistantEventStream,
  assistantMessage,
  estimateContextTokens,
  type AssistantMessage,
  type LlmContext,
  type Model,
  type StreamFn,
  type StreamOptions,
} from "@cletus/ai";
import type { AgentMessage } from "@cletus/agent";
import { SessionManager } from "../src/session/manager.js";
import { buildProjection } from "../src/session/context.js";
import { compact, selectCut } from "../src/session/compaction.js";
import { AgentSession, type CompactionProgress } from "../src/session/session.js";
import { createDefaultConfig } from "../src/config.js";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { ResourceLoader } from "../src/resources/index.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-compact-"));
  tempDirs.push(dir);
  return dir;
}

const makeUser = (content: string, timestamp: number): AgentMessage => ({
  role: "user",
  content,
  timestamp,
});

const makeAssistant = (text: string, timestamp: number): AgentMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "openai",
  model: "fake",
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
  stopReason: "stop",
  timestamp,
});

const model: Model = {
  provider: "openai",
  id: "fake",
  baseUrl: "http://localhost",
  contextWindow: 1000,
  maxOutputTokens: 8192,
};

describe("compaction", () => {
  it("selects a user/assistant boundary outside the recent window", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    for (let index = 0; index < 40; index += 1) {
      await manager.appendMessage({
        role: index % 2 === 0 ? "user" : "assistant",
        ...(index % 2 === 0
          ? { content: `user ${index} ${"x".repeat(100)}` }
          : {
              content: [{ type: "text" as const, text: `assistant ${index} ${"y".repeat(100)}` }],
              provider: "openai",
              model: "fake",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
              stopReason: "stop" as const,
            }),
        timestamp: index,
      } as AgentMessage);
    }
    const branch = manager.getBranch();
    const cut = selectCut(branch, 100);
    expect(cut).toBeGreaterThan(0);
    const entry = branch[cut];
    expect(entry?.type).toBe("message");
    if (entry?.type === "message") {
      expect(["user", "assistant"]).toContain(entry.message.role);
    }
  });

  it("appends a compaction entry and projects the summary", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    for (let index = 0; index < 10; index += 1) {
      await manager.appendMessage({
        role: index % 2 === 0 ? "user" : "assistant",
        ...(index % 2 === 0
          ? { content: `user ${index} ${"x".repeat(100)}` }
          : {
              content: [{ type: "text" as const, text: `assistant ${index}` }],
              provider: "openai",
              model: "fake",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
              stopReason: "stop" as const,
            }),
        timestamp: index,
      } as AgentMessage);
    }
    const streamFn: StreamFn = (): AssistantEventStream => {
      const stream = new AssistantEventStream();
      const message: AssistantMessage = assistantMessage(
        model,
        [{ type: "text", text: "## Goal\nsummarized" }],
        "stop",
      );
      stream.push({ type: "start", partial: message });
      stream.push({ type: "text_delta", delta: "## Goal\nsummarized" });
      stream.end(message);
      return stream;
    };
    const result = await compact(manager, model, streamFn, {
      keepRecentTokens: 20,
      force: true,
    });
    expect("skipped" in result).toBe(false);
    const projection = buildProjection(manager);
    expect(projection.compaction).toBeTruthy();
    expect(projection.messages[0]?.role).toBe("user");
    expect(
      projection.messages[0]?.role === "user" ? projection.messages[0].content : "",
    ).toContain("summarized");
  });

  it("never keeps an assistant tool call without its tool results", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    await manager.appendMessage({ role: "user", content: `goal ${"x".repeat(200)}`, timestamp: 0 });
    await manager.appendMessage({
      role: "assistant",
      content: [
        { type: "text", text: "calling" },
        { type: "toolCall", id: "call_a", name: "bash", arguments: { command: "ls" } },
      ],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "toolUse",
      timestamp: 1,
    });
    await manager.appendMessage({
      role: "toolResult",
      toolCallId: "call_a",
      toolName: "bash",
      content: [{ type: "text", text: `output ${"y".repeat(200)}` }],
      isError: false,
      timestamp: 2,
    });
    await manager.appendMessage({ role: "user", content: `next ${"z".repeat(200)}`, timestamp: 3 });
    const branch = manager.getBranch();
    const cut = selectCut(branch, 50);
    expect(cut).toBeGreaterThan(0);
    const kept = branch.slice(cut);
    const callIds = new Set<string>();
    const resultIds = new Set<string>();
    for (const entry of kept) {
      if (entry.type !== "message") continue;
      if (entry.message.role === "assistant") {
        for (const block of entry.message.content) {
          if (block.type === "toolCall") callIds.add(block.id);
        }
      } else if (entry.message.role === "toolResult") {
        resultIds.add(entry.message.toolCallId);
      }
    }
    for (const id of callIds) expect(resultIds.has(id)).toBe(true);
  });

  it("still keeps the recent window when a forced cut runs on an oversized branch", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    // Auto-compaction also passes force:true once the trigger decided; a
    // branch far above keepRecentTokens must keep ~keepRecentTokens of tail,
    // not collapse to the final exchange.
    for (let index = 0; index < 40; index += 1) {
      await manager.appendMessage({
        role: index % 2 === 0 ? "user" : "assistant",
        ...(index % 2 === 0
          ? { content: `user ${index} ${"x".repeat(400)}` }
          : {
              content: [{ type: "text" as const, text: `assistant ${index} ${"y".repeat(400)}` }],
              provider: "openai",
              model: "fake",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
              stopReason: "stop" as const,
            }),
        timestamp: index,
      } as AgentMessage);
    }
    const branch = manager.getBranch();
    const cut = selectCut(branch, 1000, { force: true });
    expect(cut).toBeGreaterThan(0);
    const keptTokens = branch.slice(cut).reduce((total, entry) => {
      if (entry.type !== "message" || entry.message.role === "custom") return total;
      const text =
        entry.message.role === "user"
          ? entry.message.content
          : entry.message.role === "assistant"
            ? entry.message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
            : "";
      return total + Math.ceil(text.length / 4);
    }, 0);
    expect(keptTokens).toBeGreaterThanOrEqual(1000);
  });

  it("compacts everything before the last exchange when forced below the keep-recent window", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    // ~600 tokens: far below keepRecentTokens=20000, but a manual /compact
    // must still summarize the older turns and keep only the last exchange.
    for (let index = 0; index < 6; index += 1) {
      await manager.appendMessage({
        role: index % 2 === 0 ? "user" : "assistant",
        ...(index % 2 === 0
          ? { content: `user ${index} ${"x".repeat(300)}` }
          : {
              content: [{ type: "text" as const, text: `assistant ${index} ${"y".repeat(300)}` }],
              provider: "openai",
              model: "fake",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
              stopReason: "stop" as const,
            }),
        timestamp: index,
      } as AgentMessage);
    }
    const streamFn: StreamFn = (): AssistantEventStream => {
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(model, [{ type: "text", text: "## Goal\nsummarized" }], "stop"));
      return stream;
    };
    const result = await compact(manager, model, streamFn, {
      keepRecentTokens: 20000,
      force: true,
    });
    expect("skipped" in result).toBe(false);
    const projection = buildProjection(manager);
    const texts = projection.messages.map((message) =>
      message.role === "user" ? message.content : "",
    );
    expect(texts.some((text) => text.includes("summarized"))).toBe(true);
    // Only the last user/assistant exchange survives verbatim.
    expect(texts.some((text) => text.includes("user 4"))).toBe(true);
    expect(texts.some((text) => text.includes("user 0"))).toBe(false);
  });

  it("lists attached images by basename in the summary input", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    await manager.appendMessage({
      role: "user",
      content: `analyze ${"x".repeat(200)}`,
      timestamp: 0,
      images: [{ mediaType: "image/png", path: "/x/shot.png" }],
    });
    for (let index = 1; index < 8; index += 1) {
      await manager.appendMessage({
        role: index % 2 === 1 ? "assistant" : "user",
        ...(index % 2 === 1
          ? {
              content: [{ type: "text" as const, text: `reply ${index}` }],
              provider: "openai",
              model: "fake",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
              stopReason: "stop" as const,
            }
          : { content: `user ${index} ${"y".repeat(100)}` }),
        timestamp: index,
      } as AgentMessage);
    }
    let summaryInput = "";
    const streamFn: StreamFn = (_model, context): AssistantEventStream => {
      summaryInput = context.messages.map((message) =>
        message.role === "user" ? message.content : "",
      ).join("\n");
      const stream = new AssistantEventStream();
      const message = assistantMessage(model, [{ type: "text", text: "## Goal\nok" }], "stop");
      stream.end(message);
      return stream;
    };
    const result = await compact(manager, model, streamFn, {
      keepRecentTokens: 20,
      force: true,
    });
    expect("skipped" in result).toBe(false);
    expect(summaryInput).toContain("[attached image: shot.png]");
    expect(summaryInput).not.toContain("/x/shot.png");
  });

  it("carries previous summary forward and never resurrects compacted history across 2nd and 3rd forced compactions", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    for (let i = 0; i < 10; i += 1) {
      await manager.appendMessage(
        i % 2 === 0
          ? makeUser(`msg-${i} ${"a".repeat(120)}`, i)
          : makeAssistant(`reply-${i} ${"b".repeat(120)}`, i),
      );
    }

    const inputs: string[] = [];
    let count = 0;
    const streamFn: StreamFn = (_model, context): AssistantEventStream => {
      count += 1;
      const input = context.messages.map((m) => (m.role === "user" ? m.content : "")).join("\n");
      inputs.push(input);
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(model, [{ type: "text", text: `## Goal\nsummary-${count}` }], "stop"));
      return stream;
    };

    // 1st forced compaction: summarizes 0..7, keeps 8..9
    const r1 = await compact(manager, model, streamFn, { keepRecentTokens: 20000, force: true });
    expect("skipped" in r1).toBe(false);
    expect(inputs[0]).toContain("msg-0");
    expect(inputs[0]).not.toContain("msg-8");

    // Immediate repeated forced compaction with only 1 exchange kept must skip
    expect(selectCut(manager.getBranch(), 20000, { force: true })).toBe(-1);
    const r1Again = await compact(manager, model, streamFn, { keepRecentTokens: 20000, force: true });
    expect("skipped" in r1Again).toBe(true);
    expect(inputs).toHaveLength(1);

    // Add 4 more messages (10..13) and run 2nd forced compaction
    for (let i = 10; i < 14; i += 1) {
      await manager.appendMessage(
        i % 2 === 0
          ? makeUser(`msg-${i} ${"a".repeat(120)}`, i)
          : makeAssistant(`reply-${i} ${"b".repeat(120)}`, i),
      );
    }
    const r2 = await compact(manager, model, streamFn, { keepRecentTokens: 20000, force: true });
    expect("skipped" in r2).toBe(false);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("summary-1");
    expect(inputs[1]).toContain("msg-8");
    expect(inputs[1]).toContain("msg-10");
    expect(inputs[1]).not.toContain("msg-0");
    expect(inputs[1]).not.toContain("msg-6");
    expect(inputs[1]).not.toContain("msg-12");

    // Projection after 2nd compaction keeps only summary-2 and 12..13
    const p2 = buildProjection(manager);
    const p2Text = JSON.stringify(p2.messages);
    expect(p2Text).toContain("summary-2");
    expect(p2Text).toContain("msg-12");
    expect(p2Text).not.toContain("msg-0");
    expect(p2Text).not.toContain("msg-8");

    // Add 4 more messages (14..17) and run 3rd forced compaction
    for (let i = 14; i < 18; i += 1) {
      await manager.appendMessage(
        i % 2 === 0
          ? makeUser(`msg-${i} ${"a".repeat(120)}`, i)
          : makeAssistant(`reply-${i} ${"b".repeat(120)}`, i),
      );
    }
    const r3 = await compact(manager, model, streamFn, { keepRecentTokens: 20000, force: true });
    expect("skipped" in r3).toBe(false);
    expect(inputs).toHaveLength(3);
    expect(inputs[2]).toContain("summary-2");
    expect(inputs[2]).toContain("msg-12");
    expect(inputs[2]).toContain("msg-14");
    expect(inputs[2]).not.toContain("msg-0");
    expect(inputs[2]).not.toContain("msg-8");
    expect(inputs[2]).not.toContain("msg-10");
    expect(inputs[2]).not.toContain("msg-16");

    const p3 = buildProjection(manager);
    const p3Text = JSON.stringify(p3.messages);
    expect(p3Text).toContain("summary-3");
    expect(p3Text).toContain("msg-16");
    expect(p3Text).not.toContain("msg-12");
    expect(p3Text).not.toContain("msg-0");
  });

  it("carries previous summary forward and never cuts before previousFirstKeptIndex when cut <= previousCompactionIndex", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    const entries = [];
    for (let i = 0; i < 12; i += 1) {
      entries.push(
        await manager.appendMessage(
          i % 2 === 0
            ? makeUser(`turn-${i} ${"x".repeat(80)}`, i)
            : makeAssistant(`ans-${i} ${"y".repeat(80)}`, i),
        ),
      );
    }
    // Compaction 1 keeps entries[6..11]; compaction entry itself sits at index 12.
    await manager.appendCompaction("## Goal\nprior-summary-v1", entries[6]!.id, 500);

    let capturedInput = "";
    const streamFn: StreamFn = (_model, context): AssistantEventStream => {
      capturedInput = context.messages
        .map((m) => (m.role === "user" ? m.content : ""))
        .join("\n");
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(model, [{ type: "text", text: "## Goal\nprior-summary-v2" }], "stop"));
      return stream;
    };

    // Forced compaction cuts at entries[10] (index 10 <= previousCompactionIndex 12,
    // and >= previousFirstKeptIndex 6).
    const cut = selectCut(manager.getBranch(), 20000, { force: true });
    expect(cut).toBe(10);

    const result = await compact(manager, model, streamFn, {
      keepRecentTokens: 20000,
      force: true,
    });
    expect("skipped" in result).toBe(false);
    expect(capturedInput).toContain("prior-summary-v1");
    expect(capturedInput).toContain("turn-6");
    expect(capturedInput).toContain("turn-8");
    expect(capturedInput).not.toContain("turn-0");
    expect(capturedInput).not.toContain("turn-4");
    expect(capturedInput).not.toContain("turn-10");

    const projection = buildProjection(manager);
    const projectedText = JSON.stringify(projection.messages);
    expect(projectedText).toContain("prior-summary-v2");
    expect(projectedText).toContain("turn-10");
    expect(projectedText).not.toContain("turn-6");
    expect(projectedText).not.toContain("turn-0");
  });

  it("runs auto-compaction strictly on the active projection window across 2nd and 3rd compactions", async () => {
    const smallModel: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 1000,
      maxOutputTokens: 200,
    };
    const manager = SessionManager.inMemory(process.cwd());
    // Push well past contextWindow (1000 - 200 = 800) with early turns
    for (let i = 0; i < 8; i += 1) {
      await manager.appendMessage(
        i % 2 === 0
          ? makeUser(`phase1-${i} ${"x".repeat(480)}`, i)
          : makeAssistant(`phase1-ans-${i} ${"y".repeat(480)}`, i),
      );
    }
    await manager.appendMessage(makeUser("keep-tail-u1", 8));
    await manager.appendMessage(makeAssistant("keep-tail-a1", 9));

    const inputs: string[] = [];
    let num = 0;
    const streamFn: StreamFn = (_m, context): AssistantEventStream => {
      num += 1;
      inputs.push(context.messages.map((m) => (m.role === "user" ? m.content : "")).join("\n"));
      const stream = new AssistantEventStream();
      stream.end(
        assistantMessage(smallModel, [{ type: "text", text: `## Goal\nauto-summary-${num}` }], "stop"),
      );
      return stream;
    };

    // 1st auto-compaction
    const r1 = await compact(manager, smallModel, streamFn, {
      keepRecentTokens: 40,
      reserveTokens: 200,
    });
    expect("skipped" in r1).toBe(false);

    // Active window is now tiny (auto-summary-1 + keep-tail-u1/a1).
    // A second auto-compaction must SKIP even though compacted phase1 messages are huge.
    const rSkip = await compact(manager, smallModel, streamFn, {
      keepRecentTokens: 40,
      reserveTokens: 200,
    });
    expect("skipped" in rSkip).toBe(true);
    expect(inputs).toHaveLength(1);

    // Grow active window past threshold again for 2nd auto-compaction
    for (let i = 10; i < 18; i += 1) {
      await manager.appendMessage(
        i % 2 === 0
          ? makeUser(`phase2-${i} ${"x".repeat(480)}`, i)
          : makeAssistant(`phase2-ans-${i} ${"y".repeat(480)}`, i),
      );
    }
    await manager.appendMessage(makeUser("keep-tail-u2", 18));
    await manager.appendMessage(makeAssistant("keep-tail-a2", 19));

    const r2 = await compact(manager, smallModel, streamFn, {
      keepRecentTokens: 40,
      reserveTokens: 200,
    });
    expect("skipped" in r2).toBe(false);
    if (!("skipped" in r2) && !("skipped" in r1)) {
      // tokensBefore on 2nd compaction must exclude phase1 history
      expect(r2.tokensBefore).toBeLessThan(r1.tokensBefore + 500);
    }
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("auto-summary-1");
    expect(inputs[1]).not.toContain("phase1-0");

    // Grow active window past threshold again for 3rd auto-compaction
    for (let i = 20; i < 28; i += 1) {
      await manager.appendMessage(
        i % 2 === 0
          ? makeUser(`phase3-${i} ${"x".repeat(480)}`, i)
          : makeAssistant(`phase3-ans-${i} ${"y".repeat(480)}`, i),
      );
    }
    await manager.appendMessage(makeUser("keep-tail-u3", 28));
    await manager.appendMessage(makeAssistant("keep-tail-a3", 29));

    const r3 = await compact(manager, smallModel, streamFn, {
      keepRecentTokens: 40,
      reserveTokens: 200,
    });
    expect("skipped" in r3).toBe(false);
    expect(inputs).toHaveLength(3);
    expect(inputs[2]).toContain("auto-summary-2");
    expect(inputs[2]).not.toContain("phase1-0");
    expect(inputs[2]).not.toContain("phase2-10");
  });

  it("counts previous summary tokens toward tokensBefore in auto-compaction", async () => {
    const smallModel: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 1000,
      maxOutputTokens: 200,
    };
    const manager = SessionManager.inMemory(process.cwd());
    const u0 = await manager.appendMessage(makeUser("old", 0));
    await manager.appendMessage(makeAssistant("old-a", 1));
    const u2 = await manager.appendMessage(makeUser("kept-u", 2));
    await manager.appendMessage(makeAssistant("kept-a", 3));
    // Large summary (~700 tokens) + active messages (~150 tokens) > 750 threshold
    await manager.appendCompaction(`## Goal\n${"s".repeat(2800)}`, u2.id, 100);
    await manager.appendMessage(makeUser(`recent-u ${"r".repeat(200)}`, 4));
    await manager.appendMessage(makeAssistant(`recent-a ${"r".repeat(200)}`, 5));
    expect(u0.id).toBeTruthy();

    let called = false;
    const streamFn: StreamFn = (): AssistantEventStream => {
      called = true;
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(smallModel, [{ type: "text", text: "## Goal\ncompact" }], "stop"));
      return stream;
    };

    const result = await compact(manager, smallModel, streamFn, {
      keepRecentTokens: 40,
      reserveTokens: 250,
    });
    expect("skipped" in result).toBe(false);
    expect(called).toBe(true);
  });

  it("caps summarizer input against model.contextWindow minus output reserve", async () => {
    const tightModel: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 800,
      maxOutputTokens: 200,
    };
    const manager = SessionManager.inMemory(process.cwd());
    // Oversized history (~5000 tokens, mixing ASCII and CJK) before cut
    await manager.appendMessage(makeUser(`goal ${"x".repeat(6000)}`, 0));
    await manager.appendMessage(makeAssistant(`analysis ${"汉".repeat(2000)}`, 1));
    await manager.appendMessage(makeUser(`more ${"y".repeat(6000)}`, 2));
    await manager.appendMessage(makeAssistant("recent reply", 3));
    await manager.appendMessage(makeUser("latest question", 4));
    await manager.appendMessage(makeAssistant("latest answer", 5));

    let seenContext: LlmContext | undefined;
    let seenOpts: StreamOptions | undefined;
    const streamFn: StreamFn = (_m, context, options): AssistantEventStream => {
      seenContext = context;
      seenOpts = options;
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(tightModel, [{ type: "text", text: "## Goal\ncapped" }], "stop"));
      return stream;
    };

    const result = await compact(manager, tightModel, streamFn, {
      keepRecentTokens: 20,
      force: true,
      instructions: "Preserve the build constraints",
    });
    expect("skipped" in result).toBe(false);
    expect(seenContext).toBeDefined();
    const totalTokens = estimateContextTokens(seenContext!) + (seenOpts?.maxTokens ?? 0);
    expect(totalTokens).toBeLessThanOrEqual(tightModel.contextWindow);
    const promptText = seenContext!.messages
      .map((m) => (m.role === "user" ? m.content : ""))
      .join("\n");
    expect(promptText).toContain("Preserve the build constraints");
  });

  it("prepareRequest does not emit bogus compaction done or replace projection when compaction skips", async () => {
    const home = await makeTempDir();
    const cwd = await makeTempDir();
    const tinyModel: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 400,
      maxOutputTokens: 100,
    };
    const manager = await SessionManager.create(cwd, { home });
    const compactionEvents: CompactionProgress[] = [];
    let llmCalls = 0;
    let seenUserMessage = "";
    const streamFn: StreamFn = (_m, context): AssistantEventStream => {
      llmCalls += 1;
      const last = context.messages[context.messages.length - 1];
      if (last?.role === "user") seenUserMessage = last.content;
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(tinyModel, [{ type: "text", text: "ok" }], "stop"));
      return stream;
    };

    const config = createDefaultConfig();
    config.compaction.reserveTokens = 100;
    config.compaction.keepRecentTokens = 200;

    const session = await AgentSession.create({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: tinyModel,
      sessionManager: manager,
      permissions: new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: true,
        interactive: false,
      }),
      resources: new ResourceLoader(cwd, home),
      streamFn,
      onCompaction: (event) => compactionEvents.push(event),
    });

    // Single huge user prompt pushes estimated context above window,
    // triggering shouldCompact(), but there are zero prior exchanges to compact.
    await session.prompt(`single-huge-prompt ${"z".repeat(2000)}`);
    expect(compactionEvents).toEqual([]);
    expect(llmCalls).toBe(1);
    expect(seenUserMessage).toContain("single-huge-prompt");
    await session.dispose();
  });

  it("serializes assistant messages containing redacted_thinking blocks cleanly during compaction (H25)", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    await manager.appendMessage(makeUser(`first goal ${"x".repeat(200)}`, 0));
    await manager.appendMessage({
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "opaque-redacted-payload" } as unknown as never,
        { type: "text", text: "clean assistant summary input" },
      ],
      provider: "anthropic",
      model: "claude-sonnet",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      stopReason: "stop",
      timestamp: 1,
    });
    await manager.appendMessage(makeUser("recent question", 2));
    await manager.appendMessage(makeAssistant("recent answer", 3));

    let summarizerInput = "";
    const streamFn: StreamFn = (_m, context): AssistantEventStream => {
      summarizerInput = context.messages
        .map((m) => (m.role === "user" ? m.content : ""))
        .join("\n");
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(model, [{ type: "text", text: "## Goal\nsummarized" }], "stop"));
      return stream;
    };

    const result = await compact(manager, model, streamFn, {
      keepRecentTokens: 20000,
      force: true,
    });
    expect("skipped" in result).toBe(false);
    expect(summarizerInput).toContain("clean assistant summary input");
    expect(summarizerInput).not.toContain("[tool undefined]");
    expect(summarizerInput).not.toContain("opaque-redacted-payload");
  });

  it("forwards PrepareRequestContext.signal into auto-compaction when present (H29)", async () => {
    const home = await makeTempDir();
    const cwd = await makeTempDir();
    const smallModel: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 400,
      maxOutputTokens: 100,
    };
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(makeUser(`old-turn ${"x".repeat(1200)}`, 0));
    await manager.appendMessage(makeAssistant(`old-reply ${"y".repeat(1200)}`, 1));
    await manager.appendMessage(makeUser("recent-turn", 2));
    await manager.appendMessage(makeAssistant("recent-reply", 3));

    let receivedSignal: AbortSignal | undefined;
    const streamFn: StreamFn = (_m, _context, options): AssistantEventStream => {
      receivedSignal = options?.signal;
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(smallModel, [{ type: "text", text: "## Goal\nok" }], "stop"));
      return stream;
    };

    const config = createDefaultConfig();
    config.compaction.reserveTokens = 100;
    config.compaction.keepRecentTokens = 20;

    const session = await AgentSession.create({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: smallModel,
      sessionManager: manager,
      permissions: new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: true,
        interactive: false,
      }),
      resources: new ResourceLoader(cwd, home),
      streamFn,
    });

    const controller = new AbortController();
    const prepareRequest = (
      session as unknown as {
        prepareRequest: (ctx: {
          systemPrompt: string;
          messages: AgentMessage[];
          tools: unknown[];
          model: Model;
          signal?: AbortSignal;
        }) => Promise<unknown>;
      }
    ).prepareRequest.bind(session);

    await prepareRequest({
      systemPrompt: "",
      messages: buildProjection(manager).messages,
      tools: [],
      model: smallModel,
      signal: controller.signal,
    });

    expect(receivedSignal).toBe(controller.signal);
    await session.dispose();
  });
});