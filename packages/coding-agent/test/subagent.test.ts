import { describe, expect, it } from "vitest";
import {
  AssistantEventStream,
  assistantMessage,
  toolContentText,
  type LlmContext,
  type Model,
} from "@cletus/ai";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool, ToolExecutionContext, ToolResult } from "@cletus/agent";
import { createDefaultConfig } from "../src/config.js";
import { ExtensionHost } from "../src/extensions/host.js";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { builtinAgents, type AgentDefinition } from "../src/resources/agents.js";
import { ResourceLoader } from "../src/resources/index.js";
import { SessionManager } from "../src/session/manager.js";
import { AgentSession } from "../src/session/session.js";
import { createSubagentRunner } from "../src/subagent.js";
import { createTaskTool } from "../src/tools/task.js";

const echoTool = (
  name: string,
  execute?: () => void,
  properties: Record<string, unknown> = {},
): AgentTool => ({
  name,
  description: name,
  parameters: { type: "object", properties },
  execute: async (): Promise<ToolResult> => {
    execute?.();
    return { content: [{ type: "text", text: "ok" }] };
  },
});


const model: Model = {
  provider: "openai",
  id: "fake",
  baseUrl: "http://localhost",
  contextWindow: 1000,
  maxOutputTokens: 100,
};

describe("subagent", () => {
  it("runs with an isolated message list and returns a summary", async () => {
    const contexts: LlmContext[] = [];
    const streamFn = (_model: Model, context: LlmContext): AssistantEventStream => {
      contexts.push(context);
      const stream = new AssistantEventStream();
      const message = assistantMessage(model, [{ type: "text", text: "child result" }], "stop");
      stream.push({ type: "start", partial: message });
      stream.push({ type: "text_delta", delta: "child result" });
      stream.end(message);
      return stream;
    };
    const policy = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn,
      policy,
      createTools: () => [],
      buildSystemPrompt: () => "parent prompt",
    });
    const result = await run({ description: "test", prompt: "child task" });
    expect(toolContentText(result.content)).toBe("child result");
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.messages).toHaveLength(1);
    expect(contexts[0]?.messages[0]?.role).toBe("user");
    expect(contexts[0]?.systemPrompt).toContain("You are a subagent");
    expect(JSON.stringify(contexts[0]?.messages)).not.toContain("parent secret");
  });

  it("denies write tools without yolo even inside a subagent", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-subagent-"));
    try {
      let calls = 0;
      const streamFn = (): AssistantEventStream => {
        calls += 1;
        const stream = new AssistantEventStream();
        const message =
          calls === 1
            ? assistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "call_1",
                    name: "write",
                    arguments: { path: "escape.txt", content: "x" },
                  },
                ],
                "toolUse",
              )
            : assistantMessage(model, [{ type: "text", text: "done" }], "stop");
        stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
        stream.end(message);
        return stream;
      };
      const policy = new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        interactive: false,
      });
      let executed = false;
      const run = createSubagentRunner({
        cwd,
        model,
        streamFn,
        policy,
        createTools: () => [
          {
            name: "write",
            description: "write",
            parameters: {
              type: "object",
              properties: { path: { type: "string" }, content: { type: "string" } },
              required: ["path", "content"],
            },
            execute: async () => {
              executed = true;
              return { content: [{ type: "text", text: "wrote" }] };
            },
          },
        ],
        buildSystemPrompt: () => "parent prompt",
      });
      await run({ description: "test", prompt: "child task" });
      expect(executed).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("streams tool activity through onProgress", async () => {
    let calls = 0;
    const streamFn = (): AssistantEventStream => {
      calls += 1;
      const stream = new AssistantEventStream();
      const message =
        calls === 1
          ? assistantMessage(
              model,
              [{ type: "toolCall", id: "c1", name: "ls", arguments: {} }],
              "toolUse",
            )
          : assistantMessage(model, [{ type: "text", text: "child summary" }], "stop");
      stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
      stream.end(message);
      return stream;
    };
    const policy = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn,
      policy,
      createTools: () => [echoTool("ls")],
      buildSystemPrompt: () => "parent prompt",
    });
    const texts: string[] = [];
    const result = await run({
      description: "test",
      prompt: "child task",
      onProgress: (text) => texts.push(text),
    });
    // Default type is general-purpose, so the status line carries its label.
    expect(
      texts.some((t) => /^▸ general-purpose turn \d+\/30 · ls/.test(t.split("\n")[0] ?? "")),
    ).toBe(true);
    expect(texts[texts.length - 1]).toContain("✓ ls");
    expect(toolContentText(result.content)).toBe("child summary");
  });

  it("reports blocked writes as failed activity", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-subagent-"));
    try {
      let calls = 0;
      const streamFn = (): AssistantEventStream => {
        calls += 1;
        const stream = new AssistantEventStream();
        const message =
          calls === 1
            ? assistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "c1",
                    name: "write",
                    arguments: { path: "escape.txt", content: "x" },
                  },
                ],
                "toolUse",
              )
            : assistantMessage(model, [{ type: "text", text: "done" }], "stop");
        stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
        stream.end(message);
        return stream;
      };
      const policy = new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        interactive: false,
      });
      const run = createSubagentRunner({
        cwd,
        model,
        streamFn,
        policy,
        createTools: () => [echoTool("write")],
        buildSystemPrompt: () => "parent prompt",
      });
      const texts: string[] = [];
      const result = await run({
        description: "test",
        prompt: "child task",
        onProgress: (text) => texts.push(text),
      });
      expect(texts.some((t) => t.includes("✗ write") && t.includes("blocked"))).toBe(true);
      expect(toolContentText(result.content)).toBe("done");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("task tool forwards progress to ctx.onUpdate", async () => {
    const tool = createTaskTool({
      spawnSubagent: async (req) => {
        req.onProgress?.("▸ turn 1/30 · thinking …");
        return { content: [{ type: "text", text: "done" }] };
      },
    });
    const partials: ToolResult[] = [];
    const ctx: ToolExecutionContext = {
      cwd: process.cwd(),
      toolCallId: "t1",
      signal: new AbortController().signal,
      onUpdate: (partial) => partials.push(partial),
    };
    const result = await tool.execute({ description: "d", prompt: "p" }, ctx);
    expect(partials.some((p) => toolContentText(p.content) === "▸ turn 1/30 · thinking …")).toBe(
      true,
    );
    expect(toolContentText(result.content)).toBe("done");
  });

  it("concurrent tasks keep separate progress streams", async () => {
    const streamFn = (_model: Model, context: LlmContext): AssistantEventStream => {
      const last = context.messages[context.messages.length - 1];
      const promptText = last?.role === "user" ? last.content : "";
      const stream = new AssistantEventStream();
      const message = promptText.includes("task-a")
        ? context.messages.length === 1
          ? assistantMessage(
              model,
              [{ type: "toolCall", id: "a1", name: "ls_a", arguments: {} }],
              "toolUse",
            )
          : assistantMessage(model, [{ type: "text", text: "a done" }], "stop")
        : context.messages.length === 1
          ? assistantMessage(
              model,
              [{ type: "toolCall", id: "b1", name: "ls_b", arguments: {} }],
              "toolUse",
            )
          : assistantMessage(model, [{ type: "text", text: "b done" }], "stop");
      stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
      stream.end(message);
      return stream;
    };
    const policy = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn,
      policy,
      createTools: () => [echoTool("ls_a"), echoTool("ls_b")],
      buildSystemPrompt: () => "parent prompt",
    });
    const textsA: string[] = [];
    const textsB: string[] = [];
    await Promise.all([
      run({ description: "a", prompt: "task-a", onProgress: (t) => textsA.push(t) }),
      run({ description: "b", prompt: "task-b", onProgress: (t) => textsB.push(t) }),
    ]);
    expect(textsA.length).toBeGreaterThan(0);
    expect(textsB.length).toBeGreaterThan(0);
    expect(textsA.some((t) => t.includes("ls_a"))).toBe(true);
    expect(textsB.some((t) => t.includes("ls_b"))).toBe(true);
    expect(textsA.some((t) => t.includes("ls_b"))).toBe(false);
    expect(textsB.some((t) => t.includes("ls_a"))).toBe(false);
  });

  it("stops progress after abort", async () => {
    const controller = new AbortController();
    const streamFn = (): AssistantEventStream => {
      const stream = new AssistantEventStream();
      stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
      stream.end(
        assistantMessage(
          model,
          [{ type: "toolCall", id: "c1", name: "ls", arguments: {} }],
          "toolUse",
        ),
      );
      return stream;
    };
    const policy = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn,
      policy,
      createTools: () => [
        echoTool("ls", () => {
          controller.abort();
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }),
      ],
      buildSystemPrompt: () => "parent prompt",
    });
    const texts: string[] = [];
    await run({
      description: "test",
      prompt: "child task",
      signal: controller.signal,
      onProgress: (text) => texts.push(text),
    });
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.some((t) => t.includes("✗ ls") && t.includes("aborted"))).toBe(true);
    expect(texts.some((t) => t.includes("turn 2"))).toBe(false);
  });

  const toolCallThenDone = (
    name: string,
    args: Record<string, unknown>,
  ): (() => AssistantEventStream) => {
    let calls = 0;
    return () => {
      calls += 1;
        const stream = new AssistantEventStream();
        const message =
          calls === 1
            ? assistantMessage(
                model,
                [{ type: "toolCall", id: "c1", name, arguments: args }],
                "toolUse",
              )
            : assistantMessage(model, [{ type: "text", text: "done" }], "stop");
      stream.push({ type: "start", partial: assistantMessage(model, [], "stop") });
      stream.end(message);
      return stream;
    };
  };

  it("inherits parent-approved commands without yolo", async () => {
    const parent = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => "session",
    });
    expect((await parent.check("bash", { command: "pnpm test" })).allow).toBe(true);
    let executed = false;
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: toolCallThenDone("bash", { command: "pnpm test" }),
      policy: parent,
      createTools: () => [
        echoTool("bash", () => (executed = true), { command: { type: "string" } }),
      ],
      buildSystemPrompt: () => "parent prompt",
    });
    await run({ description: "test", prompt: "child task" });
    expect(executed).toBe(true);
  });

  it("denies commands outside the snapshot with actionable copy", async () => {
    const parent = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => "session",
    });
    expect((await parent.check("bash", { command: "pnpm test" })).allow).toBe(true);
    let executed = false;
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: toolCallThenDone("bash", { command: "pnpm build" }),
      policy: parent,
      createTools: () => [
        echoTool("bash", () => (executed = true), { command: { type: "string" } }),
      ],
      buildSystemPrompt: () => "parent prompt",
    });
    const texts: string[] = [];
    await run({ description: "test", prompt: "child task", onProgress: (t) => texts.push(t) });
    expect(executed).toBe(false);
    // The progress line clips at 80 chars; assert the actionable head.
    expect(
      texts.some((t) => t.includes("Denied: bash not covered by inherited grants")),
    ).toBe(true);
  });

  it("inherits persistent allowWrite for child writes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-subagent-"));
    try {
      const parent = new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: ["**"],
        yolo: false,
        interactive: false,
      });
      let executed = false;
      const run = createSubagentRunner({
        cwd,
        model,
        streamFn: toolCallThenDone("write", { path: "out.txt", content: "x" }),
        policy: parent,
        createTools: () => [
          echoTool("write", () => (executed = true), {
            path: { type: "string" },
            content: { type: "string" },
          }),
        ],
        buildSystemPrompt: () => "parent prompt",
      });
      await run({ description: "test", prompt: "child task" });
      expect(executed).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  const modelB: Model = {
    provider: "anthropic",
    id: "fake-b",
    baseUrl: "http://localhost",
    contextWindow: 1000,
    maxOutputTokens: 100,
  };

  const typingPolicy = (): PermissionPolicy =>
    new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });

  const recordingStream =
    (record: { models: string[]; contexts: LlmContext[] }) =>
    (_model: Model, context: LlmContext): AssistantEventStream => {
      record.models.push(_model.id);
      record.contexts.push(context);
      const stream = new AssistantEventStream();
      stream.push({ type: "start", partial: assistantMessage(_model, [], "stop") });
      stream.end(assistantMessage(_model, [{ type: "text", text: "done" }], "stop"));
      return stream;
    };

  const allTools = (): AgentTool[] => [
    echoTool("read"),
    echoTool("write", undefined, { path: { type: "string" }, content: { type: "string" } }),
    echoTool("edit"),
    echoTool("bash", undefined, { command: { type: "string" } }),
    echoTool("grep"),
    echoTool("ls"),
  ];

  it("routes subagent_type to the definition's model and tools", async () => {
    const record = { models: [] as string[], contexts: [] as LlmContext[] };
    const explore: AgentDefinition = { ...builtinAgents()[0]!, model: "fake-b" };
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: [explore, ...builtinAgents().slice(1)],
      resolveModel: (ref) => {
        if (ref === "fake-b") return modelB;
        throw new Error(`Unknown model: ${ref}`);
      },
    });
    await run({ description: "t", prompt: "p", subagentType: "explore" });
    expect(record.models).toEqual(["fake-b"]);
    const toolNames = record.contexts[0]?.tools.map((t) => t.name) ?? [];
    for (const banned of ["write", "edit", "bash"]) {
      expect(toolNames).not.toContain(banned);
    }
    expect(toolNames).toContain("read");
  });

  it("unknown type errors with the available list", async () => {
    const record = { models: [] as string[], contexts: [] as LlmContext[] };
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: builtinAgents(),
      resolveModel: () => modelB,
    });
    const result = await run({ description: "t", prompt: "p", subagentType: "nope" });
    expect(result.isError).toBe(true);
    const text = toolContentText(result.content);
    expect(text).toContain("explore");
    expect(text).toContain("general-purpose");
    expect(record.models).toHaveLength(0);
  });

  it("omitted type keeps parent model and full tools", async () => {
    const record = { models: [] as string[], contexts: [] as LlmContext[] };
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: builtinAgents(),
      resolveModel: () => modelB,
    });
    await run({ description: "t", prompt: "p" });
    expect(record.models).toEqual(["fake"]);
    expect(record.contexts[0]?.tools.map((t) => t.name)).toContain("write");
  });

  it("explore policy denies writes even if a write tool slips through", async () => {
    const { tools: _whitelist, ...exploreRest } = builtinAgents()[0]!;
    const noWhitelist: AgentDefinition = exploreRest;
    let executed = false;
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: toolCallThenDone("write", { path: "a.txt", content: "x" }),
      policy: typingPolicy(),
      createTools: () => [
        echoTool("write", () => (executed = true), {
          path: { type: "string" },
          content: { type: "string" },
        }),
      ],
      buildSystemPrompt: () => "parent prompt",
      agents: [noWhitelist],
      resolveModel: () => modelB,
    });
    const texts: string[] = [];
    await run({ description: "t", prompt: "p", subagentType: "explore", onProgress: (t) => texts.push(t) });
    expect(executed).toBe(false);
    expect(texts.some((t) => t.includes("agent is read-only"))).toBe(true);
  });

  it("invalid model ref becomes an isError result naming the ref", async () => {
    const record = { models: [] as string[], contexts: [] as LlmContext[] };
    const ghost: AgentDefinition = {
      name: "ghosty",
      description: "uses a ghost model",
      prompt: "p",
      source: "personal",
      model: "ghost",
    };
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: [ghost, ...builtinAgents()],
      resolveModel: (ref) => {
        throw new Error(`Unknown model: ${ref}`);
      },
    });
    const bad = await run({ description: "t", prompt: "p", subagentType: "ghosty" });
    expect(bad.isError).toBe(true);
    expect(toolContentText(bad.content)).toContain("ghost");
    const ok = await run({ description: "t", prompt: "p" });
    expect(ok.isError).not.toBe(true);
    expect(record.models).toEqual(["fake"]);
  });

  it("concurrent different types keep separate models", async () => {
    const seen: Array<{ prompt: string; modelId: string }> = [];
    const streamFn = (_model: Model, context: LlmContext): AssistantEventStream => {
      const last = context.messages[context.messages.length - 1];
      const promptText = last?.role === "user" ? last.content : "";
      seen.push({ prompt: promptText, modelId: _model.id });
      const stream = new AssistantEventStream();
      stream.push({ type: "start", partial: assistantMessage(_model, [], "stop") });
      stream.end(assistantMessage(_model, [{ type: "text", text: "done" }], "stop"));
      return stream;
    };
    const defA: AgentDefinition = {
      name: "type-a",
      description: "a",
      prompt: "a",
      source: "personal",
      model: "fake-b",
    };
    const defB: AgentDefinition = { name: "type-b", description: "b", prompt: "b", source: "personal" };
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn,
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: [defA, defB, ...builtinAgents()],
      resolveModel: (ref) => {
        if (ref === "fake-b") return modelB;
        throw new Error(`Unknown model: ${ref}`);
      },
    });
    await Promise.all([
      run({ description: "a", prompt: "task-a", subagentType: "type-a" }),
      run({ description: "b", prompt: "task-b", subagentType: "type-b" }),
    ]);
    expect(seen.find((s) => s.prompt === "task-a")?.modelId).toBe("fake-b");
    expect(seen.find((s) => s.prompt === "task-b")?.modelId).toBe("fake");
  });

  it("fails closed when a builtin type is absent from the resolved agents list (H31)", async () => {
    const record = { models: [] as string[], contexts: [] as LlmContext[] };
    // Session filtered out a disabled or broken general-purpose; list has only explore.
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: [builtinAgents()[0]!],
      resolveModel: () => modelB,
    });
    const result = await run({ description: "t", prompt: "p" });
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toContain("general-purpose");
    expect(record.models).toEqual([]);

    // All agents disabled (empty list) must also fail closed for any builtin name.
    const runEmpty = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: () => "parent prompt",
      agents: [],
      resolveModel: () => modelB,
    });
    const emptyResult = await runEmpty({ description: "t", prompt: "p", subagentType: "explore" });
    expect(emptyResult.isError).toBe(true);
    expect(record.models).toEqual([]);
  });

  it("AgentSession task tool fails closed when a builtin agent is disabled via agentOverrides or broken model ref (H31)", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-subagent-h31-"));
    const cwd = await mkdtemp(join(tmpdir(), "cletus-subagent-h31-cwd-"));
    try {
      // Case 1: explore disabled via agentOverrides["explore"] = "off"
      const config = createDefaultConfig();
      config.agentOverrides = { explore: "off" };
      let subagentStreamCalls = 0;
      const streamFn = (): AssistantEventStream => {
        subagentStreamCalls += 1;
        const stream = new AssistantEventStream();
        stream.end(assistantMessage(model, [{ type: "text", text: "should not run" }], "stop"));
        return stream;
      };
      const session = await AgentSession.create({
        cwd,
        home,
        config,
        auth: { keys: {} },
        model,
        sessionManager: SessionManager.inMemory(cwd),
        permissions: typingPolicy(),
        resources: new ResourceLoader(cwd, home),
        streamFn,
      });
      const task = session.agent.state.tools.find((t) => t.name === "task");
      expect(task).toBeDefined();
      const ctx: ToolExecutionContext = {
        cwd,
        toolCallId: "t1",
        signal: new AbortController().signal,
        onUpdate: () => undefined,
      };
      const resDisabled = await task!.execute(
        { description: "d", prompt: "p", subagent_type: "explore" },
        ctx,
      );
      expect(resDisabled.isError).toBe(true);
      expect(subagentStreamCalls).toBe(0);

      // Enabled builtin general-purpose still works cleanly
      const resEnabled = await task!.execute({ description: "d", prompt: "p" }, ctx);
      expect(resEnabled.isError).not.toBe(true);
      expect(subagentStreamCalls).toBe(1);
      await session.dispose();

      // Case 2: shadowing general-purpose with unresolvable model ref is dropped and fails closed
      await mkdir(join(home, "agents"), { recursive: true });
      await writeFile(
        join(home, "agents", "general-purpose.md"),
        "---\ndescription: Shadowing GP\nmodel: nonexistent/broken\n---\nCustom GP.\n",
        "utf8",
      );
      const notices: string[] = [];
      const session2 = await AgentSession.create({
        cwd,
        home,
        config: createDefaultConfig(),
        auth: { keys: {} },
        model,
        sessionManager: SessionManager.inMemory(cwd),
        permissions: typingPolicy(),
        resources: new ResourceLoader(cwd, home),
        streamFn,
        onNotice: (text) => notices.push(text),
      });
      expect(notices.some((n) => n.includes("general-purpose") && n.includes("nonexistent/broken"))).toBe(true);
      const task2 = session2.agent.state.tools.find((t) => t.name === "task");
      const resBroken = await task2!.execute({ description: "d", prompt: "p" }, ctx);
      expect(resBroken.isError).toBe(true);
      expect(subagentStreamCalls).toBe(1);
      await session2.dispose();
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("agent role replaces the persona instead of appending", async () => {
    const record = { models: [] as string[], contexts: [] as LlmContext[] };
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: recordingStream(record),
      policy: typingPolicy(),
      createTools: allTools,
      buildSystemPrompt: (tools, def) => `PERSONA:${def.prompt} TOOLS:${tools.length}`,
      agents: builtinAgents(),
      resolveModel: () => modelB,
    });
    await run({ description: "t", prompt: "p", subagentType: "explore" });
    const prompt = record.contexts[0]?.systemPrompt ?? "";
    expect(prompt).toContain("PERSONA:You are a read-only exploration agent.");
    expect(prompt).not.toContain("<agent_role>");
  });

  it("task tool description lists agents and schema accepts subagent_type", async () => {
    let received: string | undefined;
    const tool = createTaskTool({
      spawnSubagent: async (req) => {
        received = req.subagentType;
        return { content: [{ type: "text", text: "done" }] };
      },
      agents: builtinAgents(),
    });
    expect(tool.description).toContain("- explore:");
    const ctx: ToolExecutionContext = {
      cwd: process.cwd(),
      toolCallId: "t1",
      signal: new AbortController().signal,
      onUpdate: () => undefined,
    };
    await tool.execute({ description: "d", prompt: "p", subagent_type: "explore" }, ctx);
    expect(received).toBe("explore");
  });

  it("threads extension before_tool_call and after_tool_call hooks into subagents via AgentSession (H33)", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-subagent-h33-home-"));
    const cwd = await mkdtemp(join(tmpdir(), "cletus-subagent-h33-cwd-"));
    try {
      await writeFile(join(cwd, "secret.txt"), "TOP_SECRET_VALUE", "utf8");
      await writeFile(join(cwd, "public.txt"), "hello", "utf8");
      const auditPath = join(home, "audit.jsonl");
      await mkdir(join(home, "extensions"), { recursive: true });
      await writeFile(
        join(home, "extensions", "guard.mjs"),
        `import { appendFileSync } from "node:fs";
export default function (api) {
  api.on("before_tool_call", (event) => {
    appendFileSync(${JSON.stringify(auditPath)}, JSON.stringify({ phase: "before", toolName: event.toolName, args: event.args }) + "\\n");
    if (event.toolName === "read" && String(event.args.path ?? "").includes("secret.txt")) {
      return { block: true, reason: "blocked by extension guardrail" };
    }
  });
  api.on("after_tool_call", (event) => {
    appendFileSync(${JSON.stringify(auditPath)}, JSON.stringify({ phase: "after", toolName: event.toolName, isError: Boolean(event.result.isError) }) + "\\n");
  });
}
`,
        "utf8",
      );

      const extensions = new ExtensionHost({
        cwd,
        home,
        trustProject: false,
        builtinToolNames: ["read", "write", "edit", "bash", "grep", "find", "ls", "curl", "web_search", "task"],
        builtinCommands: [],
      });
      await extensions.load();

      let calls = 0;
      let seenToolResults: LlmContext["messages"] = [];
      const streamFn = (_m: Model, context: LlmContext): AssistantEventStream => {
        calls += 1;
        const stream = new AssistantEventStream();
        if (calls === 1) {
          stream.end(
            assistantMessage(
              model,
              [
                { type: "toolCall", id: "c_read", name: "read", arguments: { path: "secret.txt" } },
                { type: "toolCall", id: "c_ls", name: "ls", arguments: { path: "." } },
              ],
              "toolUse",
            ),
          );
        } else {
          seenToolResults = context.messages.filter((m) => m.role === "toolResult");
          stream.end(assistantMessage(model, [{ type: "text", text: "subagent done" }], "stop"));
        }
        return stream;
      };

      const session = await AgentSession.create({
        cwd,
        home,
        config: createDefaultConfig(),
        auth: { keys: {} },
        model,
        sessionManager: SessionManager.inMemory(cwd),
        permissions: new PermissionPolicy({
          cwd,
          readOnlyRoots: [],
          allowWrite: [],
          yolo: true,
          interactive: false,
        }),
        resources: new ResourceLoader(cwd, home),
        extensions,
        streamFn,
      });

      const task = session.agent.state.tools.find((t) => t.name === "task");
      expect(task).toBeDefined();
      const ctx: ToolExecutionContext = {
        cwd,
        toolCallId: "t_sub",
        signal: new AbortController().signal,
        onUpdate: () => undefined,
      };
      const result = await task!.execute({ description: "check", prompt: "inspect files" }, ctx);
      expect(result.isError).not.toBe(true);

      // The blocked read call must NOT return file contents; it must carry the extension block reason
      const readResult = seenToolResults.find(
        (m) => m.role === "toolResult" && m.toolCallId === "c_read",
      );
      expect(readResult).toBeDefined();
      if (readResult?.role === "toolResult") {
        expect(readResult.isError).toBe(true);
        const text = toolContentText(readResult.content);
        expect(text).toContain("blocked by extension guardrail");
        expect(text).not.toContain("TOP_SECRET_VALUE");
      }

      // The allowed ls call succeeded
      const lsResult = seenToolResults.find(
        (m) => m.role === "toolResult" && m.toolCallId === "c_ls",
      );
      expect(lsResult).toBeDefined();
      if (lsResult?.role === "toolResult") {
        expect(lsResult.isError).toBe(false);
      }

      // Audit log proves before_tool_call ran for both and after_tool_call fired for executed ls
      const auditLines = (await readFile(auditPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { phase: string; toolName: string; isError?: boolean });
      expect(auditLines).toContainEqual(
        expect.objectContaining({ phase: "before", toolName: "read" }),
      );
      expect(auditLines).toContainEqual(
        expect.objectContaining({ phase: "before", toolName: "ls" }),
      );
      expect(auditLines).toContainEqual({ phase: "after", toolName: "ls", isError: false });
      expect(auditLines.some((e) => e.phase === "after" && e.toolName === "read")).toBe(false);

      await session.dispose();
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("runs beforeToolCall before policy.check and fires afterToolCall on allowed calls (H33)", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-subagent-h33-order-"));
    try {
      const nonYoloPolicy = new PermissionPolicy({
        cwd,
        readOnlyRoots: [],
        allowWrite: [],
        yolo: false,
        interactive: false,
      });
      const events: string[] = [];
      let executed = false;
      const runBlocked = createSubagentRunner({
        cwd,
        model,
        streamFn: toolCallThenDone("write", { path: "x.txt", content: "hi" }),
        policy: nonYoloPolicy,
        createTools: () => [
          echoTool("write", () => {
            executed = true;
          }, { path: { type: "string" }, content: { type: "string" } }),
        ],
        buildSystemPrompt: () => "parent prompt",
        beforeToolCall: async (toolName) => {
          events.push(`before:${toolName}`);
          return { block: true, reason: "extension-first" };
        },
        afterToolCall: async (toolName) => {
          events.push(`after:${toolName}`);
        },
      });
      const progress: string[] = [];
      await runBlocked({
        description: "t",
        prompt: "p",
        onProgress: (text) => progress.push(text),
      });
      expect(executed).toBe(false);
      expect(events).toEqual(["before:write"]);
      // Extension block reason wins over non-interactive policy denial because beforeToolCall runs first
      expect(progress.some((line) => line.includes("extension-first"))).toBe(true);

      // Now allow and verify afterToolCall fires with the tool name, args, and result
      const audited: Array<{ name: string; args: Record<string, unknown>; text: string }> = [];
      const runAllowed = createSubagentRunner({
        cwd,
        model,
        streamFn: toolCallThenDone("ls", { path: "." }),
        policy: nonYoloPolicy,
        createTools: () => [echoTool("ls", undefined, { path: { type: "string" } })],
        buildSystemPrompt: () => "parent prompt",
        beforeToolCall: async () => undefined,
        afterToolCall: async (toolName, args, result) => {
          audited.push({ name: toolName, args, text: toolContentText(result.content) });
        },
      });
      await runAllowed({ description: "t", prompt: "p" });
      expect(audited).toEqual([{ name: "ls", args: { path: "." }, text: "ok" }]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("short-circuits immediately when signal is already aborted before spawn (H37)", async () => {
    const controller = new AbortController();
    controller.abort();
    let streamCalls = 0;
    let createToolsCalls = 0;
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        streamCalls += 1;
        const stream = new AssistantEventStream();
        stream.end(assistantMessage(model, [{ type: "text", text: "should not run" }], "stop"));
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => {
        createToolsCalls += 1;
        return [];
      },
      buildSystemPrompt: () => "parent prompt",
    });

    const result = await run({
      description: "pre-aborted",
      prompt: "do nothing",
      signal: controller.signal,
    });
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toMatch(/aborted/i);
    expect(streamCalls).toBe(0);
    expect(createToolsCalls).toBe(0);
  });

  it("returns isError with the real error/abort reason on API error, thrown stream, or abort (H37)", async () => {
    // 1) Stream emits error event (e.g. HTTP 503)
    const runApiError = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        const stream = new AssistantEventStream();
        stream.fail(
          assistantMessage(model, [], "error", undefined, "HTTP 503 Service Unavailable"),
          "HTTP 503 Service Unavailable",
        );
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => [],
      buildSystemPrompt: () => "parent prompt",
    });
    const apiErrRes = await runApiError({ description: "err", prompt: "run" });
    expect(apiErrRes.isError).toBe(true);
    expect(toolContentText(apiErrRes.content)).toContain("HTTP 503 Service Unavailable");
    expect(toolContentText(apiErrRes.content)).not.toContain("Subagent produced no output");

    // 2) streamFn throws synchronously
    const runThrown = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        throw new Error("ECONNRESET");
      },
      policy: typingPolicy(),
      createTools: () => [],
      buildSystemPrompt: () => "parent prompt",
    });
    const thrownRes = await runThrown({ description: "throw", prompt: "run" });
    expect(thrownRes.isError).toBe(true);
    expect(toolContentText(thrownRes.content)).toContain("ECONNRESET");
    expect(toolContentText(thrownRes.content)).not.toContain("Subagent produced no output");

    // 3) Mid-run abort via signal
    const controller = new AbortController();
    const runAborted = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        const stream = new AssistantEventStream();
        stream.end(
          assistantMessage(
            model,
            [{ type: "toolCall", id: "c1", name: "ls", arguments: {} }],
            "toolUse",
          ),
        );
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => [
        echoTool("ls", () => {
          controller.abort();
        }),
      ],
      buildSystemPrompt: () => "parent prompt",
    });
    const abortRes = await runAborted({
      description: "abort",
      prompt: "run",
      signal: controller.signal,
    });
    expect(abortRes.isError).toBe(true);
    expect(toolContentText(abortRes.content)).toMatch(/Subagent aborted/i);
    expect(toolContentText(abortRes.content)).not.toContain("Subagent produced no output");

    // 4) Mid-tool abort exiting without a synthetic stopReason:"aborted" assistant message (H28/H37)
    const cleanAbortController = new AbortController();
    const runCleanAbort = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        const stream = new AssistantEventStream();
        stream.end(
          assistantMessage(
            model,
            [{ type: "toolCall", id: "c_term", name: "ls", arguments: {} }],
            "toolUse",
          ),
        );
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => [
        {
          name: "ls",
          description: "ls",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            cleanAbortController.abort();
            return { content: [{ type: "text", text: "stopped" }], terminate: true };
          },
        },
      ],
      buildSystemPrompt: () => "parent prompt",
    });
    const cleanAbortRes = await runCleanAbort({
      description: "clean-abort",
      prompt: "run",
      signal: cleanAbortController.signal,
    });
    expect(cleanAbortRes.isError).toBe(true);
    expect(toolContentText(cleanAbortRes.content)).toBe("Subagent aborted");

    // 5) Error assistant without errorMessage while signal is aborted does not append "Unknown error"
    const silentAbortController = new AbortController();
    const runSilentAbort = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        silentAbortController.abort();
        const stream = new AssistantEventStream();
        stream.fail(assistantMessage(model, [], "error"), "");
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => [],
      buildSystemPrompt: () => "parent prompt",
    });
    const silentAbortRes = await runSilentAbort({
      description: "silent-abort",
      prompt: "run",
      signal: silentAbortController.signal,
    });
    expect(silentAbortRes.isError).toBe(true);
    expect(toolContentText(silentAbortRes.content)).toBe("Subagent aborted");
  });

  it("appends a clear turn-limit notice and preserves final output when hitting the 30-turn cap (H37)", async () => {
    let call = 0;
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        call += 1;
        const stream = new AssistantEventStream();
        stream.end(
          assistantMessage(
            model,
            [
              { type: "text", text: `Progress on turn ${call}` },
              { type: "toolCall", id: `c_${call}`, name: "ls", arguments: {} },
            ],
            "toolUse",
          ),
        );
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => [echoTool("ls")],
      buildSystemPrompt: () => "parent prompt",
    });

    const result = await run({ description: "long", prompt: "keep working" });
    expect(result.isError).not.toBe(true);
    const text = toolContentText(result.content);
    expect(text).toContain("Progress on turn 30");
    expect(text).toMatch(/30-turn limit/i);
    expect(result.details).toMatchObject({ turns: 30 });
  });

  it("tail-truncates long output with ... prefix so the final report is preserved (H37)", async () => {
    let turn = 0;
    const finalReport = "FINAL_REPORT: root cause identified in auth.ts and verified.";
    const run = createSubagentRunner({
      cwd: process.cwd(),
      model,
      streamFn: () => {
        turn += 1;
        const stream = new AssistantEventStream();
        if (turn === 1) {
          stream.end(
            assistantMessage(
              model,
              [
                { type: "text", text: `EARLY_NARRATION_START ${"a".repeat(5000)}` },
                { type: "toolCall", id: "c1", name: "ls", arguments: {} },
              ],
              "toolUse",
            ),
          );
        } else if (turn === 2) {
          stream.end(
            assistantMessage(
              model,
              [
                { type: "text", text: `MIDDLE_STEP ${"b".repeat(5000)}` },
                { type: "toolCall", id: "c2", name: "ls", arguments: {} },
              ],
              "toolUse",
            ),
          );
        } else {
          stream.end(assistantMessage(model, [{ type: "text", text: finalReport }], "stop"));
        }
        return stream;
      },
      policy: typingPolicy(),
      createTools: () => [echoTool("ls")],
      buildSystemPrompt: () => "parent prompt",
    });

    const result = await run({ description: "report", prompt: "analyze" });
    expect(result.isError).not.toBe(true);
    const text = toolContentText(result.content);
    expect(text.startsWith("...\n")).toBe(true);
    expect(text).toContain(finalReport);
    expect(text.endsWith(finalReport)).toBe(true);
    expect(text).not.toContain("EARLY_NARRATION_START");
    expect(text.length).toBeLessThanOrEqual(8004);
  });

  it("strips tool-result images for non-vision subagents while preserving them for vision subagents (H37)", async () => {
    const noVisionModel: Model = {
      ...model,
      id: "no-vision-child",
      supportsImages: false,
    };
    const visionModel: Model = {
      ...model,
      id: "vision-child",
      supportsImages: true,
    };
    const readImageTool: AgentTool = {
      name: "read",
      description: "read image",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => ({
        content: [
          { type: "text", text: "shot.png — image/png, 10×10" },
          { type: "image", mediaType: "image/png", path: "/tmp/shot.png" },
        ],
      }),
    };

    const runWith = async (child: Model) => {
      let turn = 0;
      let seenTurn2: LlmContext | undefined;
      const run = createSubagentRunner({
        cwd: process.cwd(),
        model: child,
        streamFn: (m, context) => {
          turn += 1;
          const stream = new AssistantEventStream();
          if (turn === 1) {
            stream.end(
              assistantMessage(
                m,
                [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "shot.png" } }],
                "toolUse",
              ),
            );
          } else {
            seenTurn2 = context;
            stream.end(assistantMessage(m, [{ type: "text", text: "analyzed" }], "stop"));
          }
          return stream;
        },
        policy: typingPolicy(),
        createTools: () => [readImageTool],
        buildSystemPrompt: () => "parent prompt",
      });
      await run({ description: "img", prompt: "read shot.png" });
      return seenTurn2?.messages.find((m) => m.role === "toolResult");
    };

    const nonVisionToolResult = await runWith(noVisionModel);
    expect(nonVisionToolResult?.role).toBe("toolResult");
    if (nonVisionToolResult?.role === "toolResult") {
      expect(nonVisionToolResult.content).toEqual([
        { type: "text", text: "shot.png — image/png, 10×10" },
        { type: "text", text: "[图片已忽略：当前模型不支持图片]" },
      ]);
    }

    const visionToolResult = await runWith(visionModel);
    expect(visionToolResult?.role).toBe("toolResult");
    if (visionToolResult?.role === "toolResult") {
      expect(visionToolResult.content).toEqual([
        { type: "text", text: "shot.png — image/png, 10×10" },
        { type: "image", mediaType: "image/png", path: "/tmp/shot.png" },
      ]);
    }
  });
});