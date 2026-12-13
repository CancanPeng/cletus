import { mkdtemp, mkdir, readFile, rm, appendFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage, ToolExecutionContext } from "@cletus/agent";
import {
  AssistantEventStream,
  assistantMessage,
  toolContentText,
  type LlmContext,
  type Model,
  type StreamFn,
} from "@cletus/ai";
import { SessionManager, encodeCwd } from "../src/session/manager.js";
import { buildProjection } from "../src/session/context.js";
import { AgentSession } from "../src/session/session.js";
import { createDefaultConfig } from "../src/config.js";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { ResourceLoader } from "../src/resources/index.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-session-"));
  dirs.push(dir);
  return dir;
}

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });

describe("SessionManager", () => {
  it("reopens the same branch and skips corrupt lines", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("hello"));
    await manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "stop",
      timestamp: 2,
    });
    const file = manager.filePath;
    expect(file).toBeTruthy();
    await appendFile(file!, "{broken\n", "utf8");
    const opened = await SessionManager.open(file!);
    expect(opened.getBranch()).toHaveLength(2);
    expect(opened.getLeafId()).toBeTruthy();
  });

  it("forks a branch into a new file", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("one"));
    await manager.appendMessage(user("two"));
    const fork = await manager.fork();
    expect(fork.sessionId).not.toBe(manager.sessionId);
    expect(fork.getBranch()).toHaveLength(2);
    const header = JSON.parse((await readFile(fork.filePath!, "utf8")).split("\n")[0] ?? "{}");
    expect(header.parentSession).toBe(manager.filePath);
  });

  it("lists sessions newest first", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("find me"));
    const infos = await SessionManager.list(cwd, { home });
    expect(infos).toHaveLength(1);
    expect(infos[0]?.firstUserText).toBe("find me");
  });

  it("encodes cwds injectively and isolates their sessions", async () => {
    expect(encodeCwd("/a/b")).not.toBe(encodeCwd("/a-b"));
    const home = await temp();
    const first = await SessionManager.create("/a/b", { home });
    await first.appendMessage(user("project one"));
    const second = await SessionManager.create("/a-b", { home });
    await second.appendMessage(user("project two"));
    const infos = await SessionManager.list("/a/b", { home });
    expect(infos).toHaveLength(1);
    expect(infos[0]?.firstUserText).toBe("project one");
  });

  it("keeps the recent tail when forking a compacted session", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("old goal"));
    const kept = await manager.appendMessage(user("recent question"));
    await manager.appendCompaction("summary of old goal", kept.id, 100);
    const fork = await manager.fork();
    const projection = buildProjection(fork);
    const texts = projection.messages.map((message) =>
      message.role === "user" ? message.content : "",
    );
    expect(texts.some((text) => text.includes("summary of old goal"))).toBe(true);
    expect(texts).toContain("recent question");
  });
});
describe("SessionManager.find", () => {
  it("resolves by exact id, file path, and unique id prefix", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("hi"));
    const id = manager.sessionId;
    const filePath = manager.filePath!;

    expect((await SessionManager.find(cwd, id, { home }))?.sessionId).toBe(id);
    expect((await SessionManager.find(cwd, filePath, { home }))?.sessionId).toBe(id);
    // The status bar and `sessions list` show a short id; resuming has to work
    // with exactly what the UI prints.
    expect((await SessionManager.find(cwd, id.slice(0, 8), { home }))?.sessionId).toBe(id);
  });

  it("returns undefined for an ambiguous prefix", async () => {
    const home = await temp();
    const cwd = await temp();
    const a = await SessionManager.create(cwd, { home, sessionId: "abcd1111-0000-0000-0000-000000000000" });
    await a.appendMessage(user("a"));
    const b = await SessionManager.create(cwd, { home, sessionId: "abcd2222-0000-0000-0000-000000000000" });
    await b.appendMessage(user("b"));
    await expect(SessionManager.find(cwd, "abcd", { home })).rejects.toThrow(/ambiguous/i);
  });

  it("returns undefined when nothing matches", async () => {
    const home = await temp();
    const cwd = await temp();
    await SessionManager.create(cwd, { home });
    expect(await SessionManager.find(cwd, "nosuchid", { home })).toBeUndefined();
  });
});

describe("image attachments", () => {
  it("saveAttachment writes bytes under the session directory and returns absolute path", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const att = await manager.saveAttachment(new Uint8Array([1, 2, 3]), "png");
    expect(att.mediaType).toBe("image/png");
    expect(isAbsolute(att.path)).toBe(true);
    expect(att.path).toContain(manager.sessionId);
    expect(await readFile(att.path)).toEqual(Buffer.from([1, 2, 3]));
    const jpg = await manager.saveAttachment(new Uint8Array([4]), "jpg");
    expect(jpg.mediaType).toBe("image/jpeg");
  });

  it("persists user images across open and still loads old files without images", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const att = await manager.saveAttachment(new Uint8Array([1]), "png");
    await manager.appendMessage({ role: "user", content: "look", timestamp: 1, images: [att] });
    const opened = await SessionManager.open(manager.filePath!);
    const branch = opened.getBranch();
    const message = branch[0];
    expect(message?.type).toBe("message");
    if (message?.type === "message" && message.message.role === "user") {
      expect(message.message.images).toEqual([att]);
    }
    // Old-format line without images must keep loading.
    await appendFile(
      manager.filePath!,
      `${JSON.stringify({ type: "message", id: "legacy01", parentId: opened.getLeafId(), timestamp: new Date().toISOString(), message: { role: "user", content: "old", timestamp: 2 } })}\n`,
      "utf8",
    );
    const reopened = await SessionManager.open(manager.filePath!);
    expect(reopened.getBranch()).toHaveLength(2);
  });

  it("strips images for models without vision in the request projection", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const att = await manager.saveAttachment(new Uint8Array([1]), "png");
    const model: Model = {
      provider: "openai",
      id: "no-vision",
      baseUrl: "http://localhost",
      contextWindow: 100000,
      maxOutputTokens: 1000,
      supportsImages: false,
    };
    let seen: LlmContext | undefined;
    const notices: string[] = [];
    const streamFn: StreamFn = (_model, context) => {
      seen = context;
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(model, [{ type: "text", text: "ok" }], "stop"));
      return stream;
    };
    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model,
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
      onNotice: (text) => notices.push(text),
    });
    await session.prompt("look", [att]);
    expect(notices.some((text) => text.includes("不支持图片"))).toBe(true);
    const userMessage = seen?.messages.find((message) => message.role === "user");
    expect(userMessage?.role).toBe("user");
    if (userMessage?.role === "user") {
      expect(userMessage.content).toContain("[图片已忽略");
      expect(userMessage.images).toBeUndefined();
    }
    // The persisted message keeps the attachment for later vision models.
    const stored = manager.getBranch()[0];
    if (stored?.type === "message" && stored.message.role === "user") {
      expect(stored.message.images).toEqual([att]);
    }
    await session.dispose();
  });

  it("strips tool result images for non-vision models but keeps the summary text", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const model: Model = {
      provider: "openai",
      id: "no-vision",
      baseUrl: "http://localhost",
      contextWindow: 100000,
      maxOutputTokens: 1000,
      supportsImages: false,
    };
    let seen: LlmContext | undefined;
    const notices: string[] = [];
    const streamFn: StreamFn = (_model, context) => {
      seen = context;
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(model, [{ type: "text", text: "ok" }], "stop"));
      return stream;
    };
    // Append before create: the session replays the branch into the agent, so
    // messages added afterwards would never reach prepareRequest.
    await manager.appendMessage({
      role: "assistant",
      content: [
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "shot.png" } },
      ],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "toolUse",
      timestamp: 0,
    });
    await manager.appendMessage({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [
        { type: "text", text: "shot.png — image/png, 10×10" },
        { type: "image", mediaType: "image/png", path: join(cwd, "shot.png") },
      ],
      isError: false,
      timestamp: 1,
    });
    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model,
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
      onNotice: (text) => notices.push(text),
    });
    await session.prompt("next");
    expect(notices.some((text) => text.includes("不支持图片"))).toBe(true);
    const toolMessage = seen?.messages.find((message) => message.role === "toolResult");
    expect(toolMessage?.content).toEqual([
      { type: "text", text: "shot.png — image/png, 10×10" },
      { type: "text", text: "[图片已忽略：当前模型不支持图片]" },
    ]);
    await session.dispose();
  });

  it("off agents are excluded from delegation", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const model: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 100000,
      maxOutputTokens: 1000,
    };
    const config = createDefaultConfig();
    config.agentOverrides = { explore: "off" };
    const session = await AgentSession.create({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model,
      sessionManager: manager,
      permissions: new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: true,
        interactive: false,
      }),
      resources: new ResourceLoader(cwd, home),
    });
    const task = session.agent.state.tools.find((tool) => tool.name === "task");
    expect(task).toBeDefined();
    expect(task?.description).not.toContain("- explore:");
    expect(task?.description).toContain("- general-purpose:");
    await session.dispose();
  });

  it("reloadAgents adopts new definition files into the task tool", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const model: Model = {
      provider: "openai",
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 100000,
      maxOutputTokens: 1000,
    };
    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model,
      sessionManager: manager,
      permissions: new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: true,
        interactive: false,
      }),
      resources: new ResourceLoader(cwd, home),
    });
    const before = session.agent.state.tools.find((tool) => tool.name === "task");
    expect(before?.description).not.toContain("- latecomer:");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(home, "agents"), { recursive: true });
    await writeFile(
      join(home, "agents", "latecomer.md"),
      `---\ndescription: Added after session start\n---\nLate role.\n`,
      "utf8",
    );
    await session.reloadAgents();
    const after = session.agent.state.tools.find((tool) => tool.name === "task");
    expect(after?.description).toContain("- latecomer:");
    await session.dispose();
  });
});

describe("buildProjection toolCall/toolResult repair (H35)", () => {
  const assistantToolCalls = (
    calls: Array<{ id: string; name: string }>,
    timestamp = 10,
  ): AgentMessage => ({
    role: "assistant",
    content: calls.map((call) => ({
      type: "toolCall" as const,
      id: call.id,
      name: call.name,
      arguments: {},
    })),
    provider: "openai",
    model: "fake",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
    stopReason: "toolUse",
    timestamp,
  });

  const toolResultMsg = (
    toolCallId: string,
    toolName: string,
    text = "ok",
    timestamp = 11,
  ): AgentMessage => ({
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp,
  });

  it("synthesizes an error toolResult for an unanswered toolCall at end of history", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    await manager.appendMessage(user("run tests"));
    await manager.appendMessage(assistantToolCalls([{ id: "call_1", name: "bash" }], 42));

    const { messages } = buildProjection(manager);
    expect(messages).toHaveLength(3);
    expect(messages[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "bash",
      isError: true,
    });
    if (messages[2]?.role === "toolResult") {
      expect(messages[2].content[0]).toMatchObject({
        type: "text",
        text: expect.stringMatching(/did not complete|interrupted/i),
      });
    }
  });

  it("synthesizes missing toolResults immediately after existing results before the next user message", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    await manager.appendMessage(user("do two things"));
    await manager.appendMessage(
      assistantToolCalls([
        { id: "call_a", name: "read" },
        { id: "call_b", name: "bash" },
      ]),
    );
    await manager.appendMessage(toolResultMsg("call_a", "read", "file contents"));
    await manager.appendMessage(user("continue please"));

    const { messages } = buildProjection(manager);
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "user",
    ]);
    expect(messages[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_a",
      isError: false,
    });
    expect(messages[3]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_b",
      toolName: "bash",
      isError: true,
    });
    expect(messages[4]).toMatchObject({ role: "user", content: "continue please" });
  });

  it("drops orphaned and mismatched toolResult messages", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    // Orphan at start of history (e.g. preceding assistant line was corrupted)
    await manager.appendMessage(toolResultMsg("orphan_start", "read", "stale"));
    await manager.appendMessage(user("hi"));
    // Orphan after a user message
    await manager.appendMessage(toolResultMsg("orphan_after_user", "bash", "stale"));
    await manager.appendMessage(assistantToolCalls([{ id: "call_real", name: "ls" }]));
    // Mismatched toolResult + real toolResult + duplicate toolResult
    await manager.appendMessage(toolResultMsg("wrong_id", "ls", "wrong"));
    await manager.appendMessage(toolResultMsg("call_real", "ls", "real"));
    await manager.appendMessage(toolResultMsg("call_real", "ls", "dup"));
    await manager.appendMessage(user("done"));

    const { messages } = buildProjection(manager);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "user"]);
    expect(messages[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_real",
      isError: false,
      content: [{ type: "text", text: "real" }],
    });
  });
});

describe("SessionManager JSONL crash recovery (H36)", () => {
  it("skips malformed session entries with missing or invalid payload fields", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("hello"));
    await manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "world" }],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "stop",
      timestamp: 2,
    });

    const malformed = [
      JSON.stringify({ type: "message" }),
      JSON.stringify({
        type: "message",
        id: "bad1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "bogus", content: "x", timestamp: 1 },
      }),
      JSON.stringify({
        type: "message",
        id: "bad2",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "assistant", content: "not-an-array" },
      }),
      JSON.stringify({
        type: "compaction",
        id: "bad3",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
      JSON.stringify({
        type: "model_change",
        id: "bad4",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
      JSON.stringify({
        type: "custom",
        id: "bad5",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
      JSON.stringify({
        type: "unknown_type",
        id: "bad6",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
    ];
    await appendFile(manager.filePath!, `${malformed.join("\n")}\n`, "utf8");

    const opened = await SessionManager.open(manager.filePath!);
    expect(opened.getBranch()).toHaveLength(2);
    expect(buildProjection(opened).messages).toHaveLength(2);
    const infos = await SessionManager.list(cwd, { home });
    expect(infos[0]?.messageCount).toBe(2);
  });

  it("cleanly terminates an unterminated trailing partial line so future appends are not glued", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("first"));
    await manager.appendMessage(user("second"));
    // Simulate crash mid-write without a trailing newline
    await appendFile(manager.filePath!, '{"type":"message","id":"partial', "utf8");

    const opened = await SessionManager.open(manager.filePath!);
    expect(opened.getBranch()).toHaveLength(2);

    await opened.appendMessage(user("third"));
    const reopened = await SessionManager.open(manager.filePath!);
    const contents = reopened
      .getBranch()
      .map((entry) => (entry.type === "message" && entry.message.role === "user" ? entry.message.content : ""));
    expect(contents).toEqual(["first", "second", "third"]);
  });

  it("cleanly terminates an unterminated valid trailing line before the next append", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const first = await manager.appendMessage(user("first"));
    // Append a valid entry without trailing newline
    await appendFile(
      manager.filePath!,
      JSON.stringify({
        type: "message",
        id: "second01",
        parentId: first.id,
        timestamp: new Date().toISOString(),
        message: user("second"),
      }),
      "utf8",
    );

    const opened = await SessionManager.open(manager.filePath!);
    expect(opened.getBranch()).toHaveLength(2);
    await opened.appendMessage(user("third"));

    const reopened = await SessionManager.open(manager.filePath!);
    const contents = reopened
      .getBranch()
      .map((entry) => (entry.type === "message" && entry.message.role === "user" ? entry.message.content : ""));
    expect(contents).toEqual(["first", "second", "third"]);
  });

  it("re-links orphaned children across a skipped mid-file corrupt line without losing earlier history", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("msg-1"));
    await manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "ans-1" }],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "stop",
      timestamp: 2,
    });
    await manager.appendMessage(user("msg-2-will-corrupt"));
    await manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "ans-2" }],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "stop",
      timestamp: 4,
    });
    await manager.appendMessage(user("msg-3"));

    // Corrupt line 3 (index 3 in lines: 0=header, 1=msg-1, 2=ans-1, 3=msg-2, 4=ans-2, 5=msg-3)
    const raw = await readFile(manager.filePath!, "utf8");
    const lines = raw.trimEnd().split("\n");
    lines[3] = "{corrupt-mid-file-line";
    await writeFile(manager.filePath!, `${lines.join("\n")}\n`, "utf8");

    const opened = await SessionManager.open(manager.filePath!);
    const branch = opened.getBranch();
    expect(branch).toHaveLength(4);
    const projected = buildProjection(opened).messages;
    expect(projected.map((m) => (m.role === "user" ? m.content : m.role))).toEqual([
      "msg-1",
      "assistant",
      "assistant",
      "msg-3",
    ]);
  });

  it("recovers when a corrupt mid-file assistant toolCall leaves an orphaned toolResult", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("start"));
    await manager.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "call_lost", name: "read", arguments: {} }],
      provider: "openai",
      model: "fake",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "toolUse",
      timestamp: 2,
    });
    await manager.appendMessage({
      role: "toolResult",
      toolCallId: "call_lost",
      toolName: "read",
      content: [{ type: "text", text: "orphaned output" }],
      isError: false,
      timestamp: 3,
    });
    await manager.appendMessage(user("after"));

    // Corrupt the assistant toolCall entry (line index 2)
    const raw = await readFile(manager.filePath!, "utf8");
    const lines = raw.trimEnd().split("\n");
    lines[2] = JSON.stringify({ type: "message" });
    await writeFile(manager.filePath!, `${lines.join("\n")}\n`, "utf8");

    const opened = await SessionManager.open(manager.filePath!);
    expect(opened.getBranch()).toHaveLength(3);
    const projected = buildProjection(opened).messages;
    expect(projected.map((m) => (m.role === "user" ? m.content : m.role))).toEqual([
      "start",
      "after",
    ]);
  });

  it("round-trips Anthropic redacted_thinking blocks and rejects malformed ones (H25)", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage(user("think quietly"));
    await manager.appendMessage({
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "opaque-encrypted-blob" } as unknown as never,
        { type: "text", text: "visible answer" },
      ],
      provider: "anthropic",
      model: "claude-sonnet",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      stopReason: "stop",
      timestamp: 2,
    });
    // Also append a malformed redacted_thinking block with non-string data.
    await appendFile(
      manager.filePath!,
      `${JSON.stringify({
        type: "message",
        id: "badred01",
        parentId: manager.getLeafId(),
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "redacted_thinking", data: 12345 }],
          provider: "anthropic",
          model: "claude-sonnet",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
          stopReason: "stop",
          timestamp: 3,
        },
      })}\n`,
      "utf8",
    );

    const opened = await SessionManager.open(manager.filePath!);
    const branch = opened.getBranch();
    expect(branch).toHaveLength(2);
    const assistantEntry = branch[1];
    expect(assistantEntry?.type).toBe("message");
    if (assistantEntry?.type === "message" && assistantEntry.message.role === "assistant") {
      expect(assistantEntry.message.content).toEqual([
        { type: "redacted_thinking", data: "opaque-encrypted-blob" },
        { type: "text", text: "visible answer" },
      ]);
    }
    const infos = await SessionManager.list(cwd, { home });
    expect(infos[0]?.messageCount).toBe(2);
  });
});

describe("AgentSession switchModel, guards, and pure image projection (H34)", () => {
  const modelA: Model = {
    provider: "openai",
    id: "model-a",
    ref: "openai/model-a",
    baseUrl: "http://localhost",
    contextWindow: 100000,
    maxOutputTokens: 1000,
    supportsImages: false,
  };

  const modelB: Model = {
    provider: "anthropic",
    id: "model-b",
    ref: "anthropic/model-b",
    baseUrl: "http://localhost",
    contextWindow: 100000,
    maxOutputTokens: 1000,
    supportsImages: true,
  };

  const childModel: Model = {
    provider: "anthropic",
    id: "child-model",
    ref: "anthropic/child-model",
    baseUrl: "http://localhost",
    contextWindow: 100000,
    maxOutputTokens: 1000,
    supportsImages: true,
  };

  const toolCtx = (cwd: string): ToolExecutionContext => ({
    cwd,
    toolCallId: "tc_1",
    signal: new AbortController().signal,
    onUpdate: () => undefined,
  });

  it("switchModel refreshes bash CLETUS_MODEL and subagent default model", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const seenModels: string[] = [];
    const seenBashOutputs: string[] = [];
    const streamFn: StreamFn = (calledModel, context) => {
      seenModels.push(calledModel.ref ?? `${calledModel.provider}/${calledModel.id}`);
      const stream = new AssistantEventStream();
      const hasToolResult = context.messages.some((m) => m.role === "toolResult");
      if (!hasToolResult) {
        stream.end(
          assistantMessage(
            calledModel,
            [
              {
                type: "toolCall",
                id: "b1",
                name: "bash",
                arguments: { command: 'printf "%s" "$CLETUS_MODEL"' },
              },
            ],
            "toolUse",
          ),
        );
      } else {
        const result = context.messages.find((m) => m.role === "toolResult");
        if (result?.role === "toolResult") {
          seenBashOutputs.push(toolContentText(result.content).split("\n")[0]?.trim() ?? "");
        }
        stream.end(assistantMessage(calledModel, [{ type: "text", text: "done" }], "stop"));
      }
      return stream;
    };

    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model: modelA,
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

    const bashBefore = session.agent.state.tools.find((t) => t.name === "bash")!;
    const outBefore = await bashBefore.execute(
      { command: 'printf "%s" "$CLETUS_MODEL"' },
      toolCtx(cwd),
    );
    expect(toolContentText(outBefore.content).split("\n")[0]?.trim()).toBe("openai/model-a");

    const taskBefore = session.agent.state.tools.find((t) => t.name === "task")!;
    await taskBefore.execute({ description: "sub1", prompt: "check env" }, toolCtx(cwd));
    expect(seenModels).toEqual(["openai/model-a", "openai/model-a"]);
    expect(seenBashOutputs).toEqual(["openai/model-a"]);

    await session.switchModel(modelB);

    const bashAfter = session.agent.state.tools.find((t) => t.name === "bash")!;
    const outAfter = await bashAfter.execute(
      { command: 'printf "%s" "$CLETUS_MODEL"' },
      toolCtx(cwd),
    );
    expect(toolContentText(outAfter.content).split("\n")[0]?.trim()).toBe("anthropic/model-b");

    const taskAfter = session.agent.state.tools.find((t) => t.name === "task")!;
    await taskAfter.execute({ description: "sub2", prompt: "check env again" }, toolCtx(cwd));
    expect(seenModels.slice(-2)).toEqual(["anthropic/model-b", "anthropic/model-b"]);
    expect(seenBashOutputs).toEqual(["openai/model-a", "anthropic/model-b"]);

    await session.dispose();
  });

  it("passes childModel into subagent tools so child bash receives child CLETUS_MODEL", async () => {
    const home = await temp();
    const cwd = await temp();
    await mkdir(join(home, "agents"), { recursive: true });
    await writeFile(
      join(home, "agents", "specialist.md"),
      "---\ndescription: Runs bash with its own model\nmodel: anthropic/child-model\n---\nRun bash.\n",
      "utf8",
    );
    const config = createDefaultConfig();
    config.models = [modelA, childModel];
    let childBashEnv = "";
    const streamFn: StreamFn = (calledModel, context) => {
      const stream = new AssistantEventStream();
      const toolResult = context.messages.find((m) => m.role === "toolResult");
      if (!toolResult) {
        stream.end(
          assistantMessage(
            calledModel,
            [
              {
                type: "toolCall",
                id: "cb1",
                name: "bash",
                arguments: { command: 'printf "%s" "$CLETUS_MODEL"' },
              },
            ],
            "toolUse",
          ),
        );
      } else if (toolResult.role === "toolResult") {
        childBashEnv = toolContentText(toolResult.content).split("\n")[0]?.trim() ?? "";
        stream.end(assistantMessage(calledModel, [{ type: "text", text: "ok" }], "stop"));
      }
      return stream;
    };

    const session = await AgentSession.create({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: modelA,
      sessionManager: SessionManager.inMemory(cwd),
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

    const task = session.agent.state.tools.find((t) => t.name === "task")!;
    const res = await task.execute(
      { description: "run", prompt: "check model", subagent_type: "specialist" },
      toolCtx(cwd),
    );
    expect(res.isError).not.toBe(true);
    expect(childBashEnv).toBe("anthropic/child-model");
    await session.dispose();
  });

  it("guards switchModel and compact while streaming", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    let activeStream: AssistantEventStream | undefined;
    const streamStarted = Promise.withResolvers<void>();
    const streamFn: StreamFn = (calledModel) => {
      const stream = new AssistantEventStream();
      activeStream = stream;
      stream.push({ type: "start", partial: assistantMessage(calledModel, [], "stop") });
      streamStarted.resolve();
      return stream;
    };

    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model: modelA,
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

    const running = session.prompt("in flight");
    await streamStarted.promise;
    expect(session.agent.state.isStreaming).toBe(true);

    await expect(session.switchModel(modelB)).rejects.toThrow(/Cannot switch model while running/i);
    await expect(session.compact()).rejects.toThrow(/Cannot compact while running/i);
    expect(session.model.id).toBe(modelA.id);
    expect(manager.getBranch().some((entry) => entry.type === "model_change")).toBe(false);

    activeStream!.end(assistantMessage(modelA, [{ type: "text", text: "done" }], "stop"));
    await running;
    expect(session.agent.state.isStreaming).toBe(false);

    await session.switchModel(modelB);
    expect(session.model.id).toBe(modelB.id);
    await session.dispose();
  });

  it("restores persisted user and toolResult images when switching from non-vision to vision", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const att = await manager.saveAttachment(new Uint8Array([1, 2, 3]), "png");
    const toolImagePath = join(cwd, "shot.png");
    await manager.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "call_img", name: "read", arguments: { path: "shot.png" } }],
      provider: "openai",
      model: "model-a",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "toolUse",
      timestamp: 1,
    });
    await manager.appendMessage({
      role: "toolResult",
      toolCallId: "call_img",
      toolName: "read",
      content: [
        { type: "text", text: "shot.png — image/png, 10×10" },
        { type: "image", mediaType: "image/png", path: toolImagePath },
      ],
      isError: false,
      timestamp: 2,
    });

    const contexts: LlmContext[] = [];
    const streamFn: StreamFn = (calledModel, context) => {
      contexts.push(context);
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(calledModel, [{ type: "text", text: "ok" }], "stop"));
      return stream;
    };

    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model: modelA,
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

    // Turn 1 on non-vision model: outbound payload strips images, in-memory messages keep them.
    await session.prompt("check this photo", [att]);
    const nonVisionCtx = contexts[0]!;
    const strippedUser = nonVisionCtx.messages.find(
      (m) => m.role === "user" && m.content.includes("check this photo"),
    );
    expect(strippedUser?.role).toBe("user");
    if (strippedUser?.role === "user") {
      expect(strippedUser.images).toBeUndefined();
      expect(strippedUser.content).toContain("[图片已忽略");
    }
    const strippedTool = nonVisionCtx.messages.find((m) => m.role === "toolResult");
    expect(strippedTool?.role).toBe("toolResult");
    if (strippedTool?.role === "toolResult") {
      expect(strippedTool.content.some((b) => b.type === "image")).toBe(false);
    }

    // In-memory agent state must not be overwritten with image-stripped messages.
    const inMemoryUser = session.agent.state.messages.find(
      (m) => m.role === "user" && m.content === "check this photo",
    );
    expect(inMemoryUser?.role).toBe("user");
    if (inMemoryUser?.role === "user") {
      expect(inMemoryUser.images).toEqual([att]);
    }

    // Switch to vision model and send another prompt: both user and toolResult images are restored.
    await session.switchModel(modelB);
    await session.prompt("now describe the images");
    const visionCtx = contexts[1]!;
    const restoredUser = visionCtx.messages.find(
      (m) => m.role === "user" && m.content.includes("check this photo"),
    );
    expect(restoredUser?.role).toBe("user");
    if (restoredUser?.role === "user") {
      expect(restoredUser.content).toBe("check this photo");
      expect(restoredUser.images).toEqual([att]);
    }
    const restoredTool = visionCtx.messages.find((m) => m.role === "toolResult");
    expect(restoredTool?.role).toBe("toolResult");
    if (restoredTool?.role === "toolResult") {
      expect(restoredTool.content).toEqual([
        { type: "text", text: "shot.png — image/png, 10×10" },
        { type: "image", mediaType: "image/png", path: toolImagePath },
      ]);
    }

    await session.dispose();
  });

  it("getContextUsage emits no side-effect image notices and turn prep emits a one-time notice", async () => {
    const home = await temp();
    const cwd = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const att = await manager.saveAttachment(new Uint8Array([9, 8, 7]), "png");
    await manager.appendMessage({
      role: "user",
      content: "persisted with image",
      timestamp: 1,
      images: [att],
    });
    const notices: string[] = [];
    const streamFn: StreamFn = (calledModel) => {
      const stream = new AssistantEventStream();
      stream.end(assistantMessage(calledModel, [{ type: "text", text: "ok" }], "stop"));
      return stream;
    };

    const session = await AgentSession.create({
      cwd,
      home,
      config: createDefaultConfig(),
      auth: { keys: {} },
      model: modelA,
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
      onNotice: (text) => notices.push(text),
    });

    // Repeated status-bar context checks must be pure and emit zero notices.
    for (let i = 0; i < 5; i += 1) {
      expect(session.getContextUsage().used).toBeGreaterThan(0);
    }
    expect(notices.filter((n) => n.includes("不支持图片"))).toHaveLength(0);

    // First turn emits exactly one warning (not twice).
    await session.prompt("turn 1");
    expect(notices.filter((n) => n.includes("不支持图片"))).toHaveLength(1);

    // Subsequent status-bar refreshes and turns without new images emit no duplicates.
    session.getContextUsage();
    session.getContextUsage();
    await session.prompt("turn 2");
    expect(notices.filter((n) => n.includes("不支持图片"))).toHaveLength(1);

    // Switching to vision and back resets the one-time notice without firing on getContextUsage().
    await session.switchModel(modelB);
    await session.switchModel(modelA);
    session.getContextUsage();
    expect(notices.filter((n) => n.includes("不支持图片"))).toHaveLength(1);
    await session.prompt("turn 3");
    expect(notices.filter((n) => n.includes("不支持图片"))).toHaveLength(2);

    await session.dispose();
  });
});
