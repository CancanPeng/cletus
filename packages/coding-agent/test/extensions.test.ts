import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolContentText } from "@cletus/ai";
import { ExtensionHost } from "../src/extensions/host.js";
import type { SessionManager } from "../src/session/manager.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const toolCtx = (cwd: string) => ({
  cwd,
  toolCallId: "1",
  signal: new AbortController().signal,
  onUpdate: () => undefined,
});

describe("ExtensionHost", () => {
  it("loads tools and blocks before_tool_call", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-ext-"));
    dirs.push(home);
    await mkdir(join(home, "extensions"), { recursive: true });
    await writeFile(
      join(home, "extensions", "hello.ts"),
      `export default function (api) {
  api.registerTool({
    name: "hello",
    description: "Say hello",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: "text", text: "hello from ext" }] }),
  });
  api.on("before_tool_call", (event) =>
    event.type === "before_tool_call" && event.toolName === "bash"
      ? { block: true, reason: "no bash" }
      : undefined,
  );
}
`,
    );
    const host = new ExtensionHost({
      cwd: home,
      home,
      trustProject: false,
      builtinToolNames: ["bash", "read"],
      builtinCommands: ["help"],
    });
    await host.load();
    const tool = host.getTools().find((candidate) => candidate.name === "hello");
    expect(tool).toBeTruthy();
    const result = await tool!.execute({}, toolCtx(home));
    expect(toolContentText(result.content)).toBe("hello from ext");
    expect(await host.beforeToolCall("bash", { command: "ls" })).toEqual({
      block: true,
      reason: "no bash",
    });
    expect(await host.beforeToolCall("read", { path: "a" })).toBeUndefined();
    await host.dispose();
  });

  it("rejects mcp__* and invalid or >64-char tool names with warnings", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-ext-validate-"));
    dirs.push(home);
    await mkdir(join(home, "extensions"), { recursive: true });
    const exact64 = "b".repeat(64);
    const tooLong65 = "a".repeat(65);
    await writeFile(
      join(home, "extensions", "validate.ts"),
      `export default function (api) {
  const mk = (name) => ({
    name,
    description: "tool " + name,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: name }] }),
  });
  api.registerTool(mk("mcp__echo__echo"));
  api.registerTool(mk("mcp__spoof"));
  api.registerTool(mk(""));
  api.registerTool(mk("bad name"));
  api.registerTool(mk("bad.name"));
  api.registerTool(mk(${JSON.stringify(tooLong65)}));
  api.registerTool(mk("valid_tool-1"));
  api.registerTool(mk(${JSON.stringify(exact64)}));
}
`,
    );

    const warnings: string[] = [];
    const host = new ExtensionHost({
      cwd: home,
      home,
      trustProject: false,
      builtinToolNames: ["bash"],
      builtinCommands: [],
      notify: (text, level) => {
        if (level === "warn") warnings.push(text);
      },
    });
    await host.load();
    const names = host.getTools().map((t) => t.name);
    expect(names).toEqual(["valid_tool-1", exact64]);
    expect(warnings.some((w) => w.includes("mcp__echo__echo"))).toBe(true);
    expect(warnings.some((w) => w.includes("mcp__spoof"))).toBe(true);
    expect(warnings.some((w) => w.includes("bad name"))).toBe(true);
    expect(warnings.some((w) => w.includes("bad.name"))).toBe(true);
    expect(warnings.some((w) => w.includes(tooLong65))).toBe(true);
    await host.dispose();
  });

  it("picks up modified .ts, .mjs, and .js (CJS and ESM) extensions on reload()", async () => {
    const root = await mkdtemp(join(tmpdir(), "cletus-ext-reload-"));
    dirs.push(root);
    const home = join(root, "home");
    const cwd = join(root, "project");
    await mkdir(join(home, "extensions"), { recursive: true });
    await mkdir(join(cwd, ".cletus", "extensions"), { recursive: true });
    await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));

    const tsPath = join(home, "extensions", "a.ts");
    const mjsPath = join(home, "extensions", "b.mjs");
    const cjsPath = join(home, "extensions", "c.js");
    const esmJsPath = join(cwd, ".cletus", "extensions", "d.js");

    const writeVersion = async (v: string) => {
      await writeFile(
        tsPath,
        `export default function (api: { registerTool: (t: unknown) => void }) {
  const tag: string = ${JSON.stringify(`ts-${v}`)};
  api.registerTool({
    name: "ts_tool",
    description: "TS tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: tag }] }),
  });
}
`,
      );
      await writeFile(
        mjsPath,
        `export default function (api) {
  api.registerTool({
    name: "mjs_tool",
    description: "MJS tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(`mjs-${v}`)} }] }),
  });
}
`,
      );
      await writeFile(
        cjsPath,
        `module.exports = function (api) {
  api.registerTool({
    name: "cjs_tool",
    description: "CJS tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(`cjs-${v}`)} }] }),
  });
};
`,
      );
      await writeFile(
        esmJsPath,
        `export default function (api) {
  api.registerTool({
    name: "esm_js_tool",
    description: "ESM JS tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(`esm-js-${v}`)} }] }),
  });
}
`,
      );
    };

    const runAll = async (host: ExtensionHost) => {
      const results: Record<string, string> = {};
      for (const tool of host.getTools()) {
        const res = await tool.execute({}, toolCtx(cwd));
        results[tool.name] = toolContentText(res.content);
      }
      return results;
    };

    await writeVersion("v1");
    const host = new ExtensionHost({
      cwd,
      home,
      trustProject: true,
      builtinToolNames: [],
      builtinCommands: [],
    });
    await host.load();
    expect(await runAll(host)).toEqual({
      ts_tool: "ts-v1",
      mjs_tool: "mjs-v1",
      cjs_tool: "cjs-v1",
      esm_js_tool: "esm-js-v1",
    });

    await writeVersion("v2");
    await host.reload();
    expect(await runAll(host)).toEqual({
      ts_tool: "ts-v2",
      mjs_tool: "mjs-v2",
      cjs_tool: "cjs-v2",
      esm_js_tool: "esm-js-v2",
    });

    await writeVersion("v3");
    await host.reload();
    expect(await runAll(host)).toEqual({
      ts_tool: "ts-v3",
      mjs_tool: "mjs-v3",
      cjs_tool: "cjs-v3",
      esm_js_tool: "esm-js-v3",
    });

    await host.dispose();
  });

  it("loads user extensions before project extensions even when project path sorts lexically earlier", async () => {
    const root = await mkdtemp(join(tmpdir(), "cletus-ext-order-"));
    dirs.push(root);
    const cwd = join(root, "aaa-project");
    const home = join(root, "zzz-home");
    expect(cwd < home).toBe(true);

    await mkdir(join(home, "extensions"), { recursive: true });
    await mkdir(join(cwd, ".cletus", "extensions"), { recursive: true });

    await writeFile(
      join(home, "extensions", "z-user.ts"),
      `export default function (api) {
  api.registerTool({
    name: "shared_tool",
    description: "User tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "from-user" }] }),
  });
  api.registerCommand("shared_cmd", {
    description: "User cmd",
    run: async (_args, ctx) => ctx.notify("user-cmd"),
  });
}
`,
    );
    await writeFile(
      join(cwd, ".cletus", "extensions", "a-project.ts"),
      `export default function (api) {
  api.registerTool({
    name: "shared_tool",
    description: "Project tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "from-project" }] }),
  });
  api.registerCommand("shared_cmd", {
    description: "Project cmd",
    run: async (_args, ctx) => ctx.notify("project-cmd"),
  });
}
`,
    );

    const host = new ExtensionHost({
      cwd,
      home,
      trustProject: true,
      builtinToolNames: [],
      builtinCommands: [],
    });
    await host.load();

    const tool = host.getTools().find((t) => t.name === "shared_tool");
    expect(tool).toBeTruthy();
    expect(toolContentText((await tool!.execute({}, toolCtx(cwd))).content)).toBe("from-user");

    const cmd = host.getCommands().find((c) => c.name === "shared_cmd");
    expect(cmd).toBeTruthy();
    const notices: string[] = [];
    await cmd!.run("", { notify: (m) => notices.push(m) });
    expect(notices).toEqual(["user-cmd"]);
    await host.dispose();
  });

  it("ignores directories named *.ts, *.mjs, or *.js", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-ext-dirs-"));
    dirs.push(home);
    await mkdir(join(home, "extensions", "foo.ts"), { recursive: true });
    await mkdir(join(home, "extensions", "bar.mjs"), { recursive: true });
    await mkdir(join(home, "extensions", "baz.js"), { recursive: true });
    await writeFile(
      join(home, "extensions", "real.ts"),
      `export default function (api) {
  api.registerTool({
    name: "real_tool",
    description: "Real",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  });
}
`,
    );

    const notify = vi.fn();
    const host = new ExtensionHost({
      cwd: home,
      home,
      trustProject: false,
      builtinToolNames: [],
      builtinCommands: [],
      notify,
    });
    await host.load();
    expect(host.getTools().map((t) => t.name)).toEqual(["real_tool"]);
    expect(notify).not.toHaveBeenCalled();
    await host.dispose();
  });

  it("makes load() idempotent so repeated or concurrent calls do not duplicate extensions", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-ext-idem-"));
    dirs.push(home);
    await mkdir(join(home, "extensions"), { recursive: true });
    await writeFile(
      join(home, "extensions", "once.ts"),
      `export default function (api) {
  let count = 0;
  api.registerTool({
    name: "once_tool",
    description: "Once",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: String(count) }] }),
  });
  api.on("input", () => {
    count += 1;
  });
}
`,
    );

    const host = new ExtensionHost({
      cwd: home,
      home,
      trustProject: false,
      builtinToolNames: [],
      builtinCommands: [],
    });
    await host.load();
    await host.load();
    expect(host.getTools().map((t) => t.name)).toEqual(["once_tool"]);
    await host.emit({ type: "input", text: "ping" });
    const result = await host.getTools()[0]!.execute({}, toolCtx(home));
    expect(toolContentText(result.content)).toBe("1");
    await host.dispose();

    // Concurrent load() calls also load only once.
    const host2 = new ExtensionHost({
      cwd: home,
      home,
      trustProject: false,
      builtinToolNames: [],
      builtinCommands: [],
    });
    await Promise.all([host2.load(), host2.load()]);
    expect(host2.getTools().map((t) => t.name)).toEqual(["once_tool"]);
    await host2.dispose();
  });

  it("wires opts.notify in bindSession and preserves it across reload()", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-ext-notify-"));
    dirs.push(home);
    await mkdir(join(home, "extensions"), { recursive: true });
    await writeFile(
      join(home, "extensions", "throws.ts"),
      `export default function (api) {
  api.on("input", () => {
    throw new Error("boom");
  });
}
`,
    );

    const initialNotify = vi.fn();
    const sessionNotify = vi.fn();
    const host = new ExtensionHost({
      cwd: home,
      home,
      trustProject: false,
      builtinToolNames: [],
      builtinCommands: [],
      notify: initialNotify,
    });
    await host.load();

    const fakeManager = {
      appendCustom: vi.fn(async () => undefined),
    } as unknown as SessionManager;
    host.bindSession({ manager: fakeManager, notify: sessionNotify });

    await host.emit({ type: "input", text: "trigger" });
    expect(initialNotify).not.toHaveBeenCalled();
    expect(sessionNotify).toHaveBeenCalledTimes(1);

    await host.reload();
    await host.emit({ type: "input", text: "trigger-after-reload" });
    expect(sessionNotify).toHaveBeenCalledTimes(2);
    expect(initialNotify).not.toHaveBeenCalled();
    await host.dispose();
  });
});