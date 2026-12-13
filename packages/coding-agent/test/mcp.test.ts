import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { toolContentText } from "@cletus/ai";
import { loadMcpConfig } from "../src/mcp/config.js";
import { allocateMcpToolName, McpManager, resolveMcpTimeoutMs } from "../src/mcp/manager.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sdkDir = resolve(import.meta.dirname, "../node_modules/@modelcontextprotocol/sdk/dist/esm");
const sdkServerUrl = pathToFileURL(join(sdkDir, "server/index.js")).href;
const sdkStdioUrl = pathToFileURL(join(sdkDir, "server/stdio.js")).href;
const sdkTypesUrl = pathToFileURL(join(sdkDir, "types.js")).href;

async function writeCustomMcpServer(
  dir: string,
  filename: string,
  opts: {
    tools: Array<{ name: string; description?: string }>;
    responseText?: string;
    delayConnectMs?: number;
    delayListToolsMs?: number;
    pidFile?: string;
    listToolsSignalFile?: string;
  },
): Promise<string> {
  const scriptPath = join(dir, filename);
  const script = `
import { writeFileSync } from "node:fs";
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};

const pidFile = ${JSON.stringify(opts.pidFile ?? null)};
if (pidFile) writeFileSync(pidFile, String(process.pid), "utf8");

const delayConnectMs = ${JSON.stringify(opts.delayConnectMs ?? 0)};
const delayListToolsMs = ${JSON.stringify(opts.delayListToolsMs ?? 0)};
const listToolsSignalFile = ${JSON.stringify(opts.listToolsSignalFile ?? null)};
const tools = ${JSON.stringify(opts.tools)};
const responseText = ${JSON.stringify(opts.responseText ?? null)};

if (delayConnectMs > 0) {
  await new Promise((r) => setTimeout(r, delayConnectMs));
}

const server = new Server(
  { name: "custom", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (listToolsSignalFile) writeFileSync(listToolsSignalFile, String(process.pid), "utf8");
  if (delayListToolsMs > 0) {
    await new Promise((r) => setTimeout(r, delayListToolsMs));
  }
  return {
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description ?? ("Tool " + t.name),
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    })),
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => ({
  content: [
    {
      type: "text",
      text: responseText ?? ("tool:" + request.params.name + ":" + String(request.params.arguments?.text ?? "")),
    },
  ],
}));

await server.connect(new StdioServerTransport());
`;
  await writeFile(scriptPath, script, "utf8");
  return scriptPath;
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(filePath, "utf8")).trim();
      if (text.length > 0) return text;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitForProcessExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

const toolCtx = (cwd: string) => ({
  cwd,
  toolCallId: "1",
  signal: new AbortController().signal,
  onUpdate: () => undefined,
});

describe("McpManager", () => {
  it("discovers and calls a stdio tool", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-"));
    dirs.push(home);
    const fixture = resolve(import.meta.dirname, "fixtures/mcp-echo-server.mjs");
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: { command: process.execPath, args: [fixture], timeout: 10 },
        },
      }),
    );
    const manager = await McpManager.create(home, home, { trustProject: false });
    await manager.start();
    const status = manager.getStatus();
    expect(status[0]).toMatchObject({ name: "echo", connected: true, toolCount: 1 });
    const tool = manager.getTools().find((candidate) => candidate.name === "mcp__echo__echo");
    expect(tool).toBeTruthy();
    const result = await tool!.execute({ text: "hi" }, toolCtx(home));
    expect(toolContentText(result.content)).toBe("echo: hi");
    await manager.dispose();
    expect(manager.getTools()).toEqual([]);
    expect(manager.getStatus()[0]).toMatchObject({ name: "echo", connected: false, toolCount: 0 });
  });

  it("clears tools/state on dispose() and allows restarting cleanly", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-restart-"));
    dirs.push(home);
    const fixture = resolve(import.meta.dirname, "fixtures/mcp-echo-server.mjs");
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: { command: process.execPath, args: [fixture], timeout: 10 },
        },
      }),
    );
    const manager = await McpManager.create(home, home, { trustProject: false });
    await manager.start();
    expect(manager.getTools()).toHaveLength(1);
    await manager.dispose();
    expect(manager.getTools()).toEqual([]);
    expect(manager.getStatus()).toEqual([{ name: "echo", connected: false, toolCount: 0 }]);

    // startPromise was reset in dispose(), so start() reconnects cleanly.
    await manager.start();
    expect(manager.getTools()).toHaveLength(1);
    expect(manager.getStatus()[0]).toMatchObject({ name: "echo", connected: true, toolCount: 1 });
    await manager.dispose();
  });

  it("aborts in-flight connect on dispose() without leaving orphaned child processes or connected state", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-inflight-connect-"));
    dirs.push(home);
    const pidFile = join(home, "slow.pid");
    const script = await writeCustomMcpServer(home, "slow-connect.mjs", {
      tools: [{ name: "ping" }],
      delayConnectMs: 10_000,
      pidFile,
    });
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          slow: { command: process.execPath, args: [script], timeout: 30 },
        },
      }),
    );

    const manager = await McpManager.create(home, home, { trustProject: false });
    const startPromise = manager.start();
    const pid = Number(await waitForFile(pidFile));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);

    await manager.dispose();
    await startPromise;

    expect(manager.getTools()).toEqual([]);
    expect(manager.getStatus()).toEqual([{ name: "slow", connected: false, toolCount: 0 }]);
    expect(await waitForProcessExit(pid)).toBe(true);
  });

  it("aborts in-flight listTools() on dispose() without leaking child process or marking connected", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-inflight-list-"));
    dirs.push(home);
    const listSignalFile = join(home, "list.pid");
    const script = await writeCustomMcpServer(home, "slow-list.mjs", {
      tools: [{ name: "ping" }],
      delayListToolsMs: 10_000,
      listToolsSignalFile: listSignalFile,
    });
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          slowlist: { command: process.execPath, args: [script], timeout: 30 },
        },
      }),
    );

    const manager = await McpManager.create(home, home, { trustProject: false });
    const startPromise = manager.start();
    const pid = Number(await waitForFile(listSignalFile));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);

    await manager.dispose();
    await startPromise;

    expect(manager.getTools()).toEqual([]);
    expect(manager.getStatus()).toEqual([{ name: "slowlist", connected: false, toolCount: 0 }]);
    expect(await waitForProcessExit(pid)).toBe(true);
  });

  it("discards in-flight start() connections when reload() is called mid-connect", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-reload-race-"));
    dirs.push(home);
    const pidFile = join(home, "old.pid");
    const slowScript = await writeCustomMcpServer(home, "slow.mjs", {
      tools: [{ name: "old_tool" }],
      delayConnectMs: 10_000,
      pidFile,
    });
    const fastFixture = resolve(import.meta.dirname, "fixtures/mcp-echo-server.mjs");

    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          old: { command: process.execPath, args: [slowScript], timeout: 30 },
        },
      }),
    );

    const manager = await McpManager.create(home, home, { trustProject: false });
    const startPromise = manager.start();
    const oldPid = Number(await waitForFile(pidFile));
    expect(Number.isInteger(oldPid) && oldPid > 0).toBe(true);

    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: { command: process.execPath, args: [fastFixture], timeout: 10 },
        },
      }),
    );

    await manager.reload();
    await startPromise;

    expect(await waitForProcessExit(oldPid)).toBe(true);
    expect(manager.getStatus()).toEqual([{ name: "echo", connected: true, toolCount: 1 }]);
    expect(manager.getTools().map((t) => t.name)).toEqual(["mcp__echo__echo"]);
    await manager.dispose();
  });

  it("deduplicates colliding tool names globally across servers (foo-bar vs foo_bar and a__b+c vs a+b__c)", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-collide-"));
    dirs.push(home);
    const sDash = await writeCustomMcpServer(home, "dash.mjs", {
      tools: [{ name: "echo" }],
      responseText: "from foo-bar",
    });
    const sUnder = await writeCustomMcpServer(home, "under.mjs", {
      tools: [{ name: "echo" }],
      responseText: "from foo_bar",
    });
    const sAB = await writeCustomMcpServer(home, "ab.mjs", {
      tools: [{ name: "c" }],
      responseText: "from a__b",
    });
    const sA = await writeCustomMcpServer(home, "a.mjs", {
      tools: [{ name: "b__c" }],
      responseText: "from a",
    });

    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "foo-bar": { command: process.execPath, args: [sDash], timeout: 10 },
          foo_bar: { command: process.execPath, args: [sUnder], timeout: 10 },
          a__b: { command: process.execPath, args: [sAB], timeout: 10 },
          a: { command: process.execPath, args: [sA], timeout: 10 },
        },
      }),
    );

    const manager = await McpManager.create(home, home, { trustProject: false });
    try {
      await manager.start();
      const tools = manager.getTools();
      expect(tools).toHaveLength(4);
      const names = tools.map((t) => t.name);
      expect(new Set(names).size).toBe(4);
      for (const name of names) {
        expect(name.startsWith("mcp__")).toBe(true);
        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      }

      const outputs = await Promise.all(
        tools.map(async (tool) => toolContentText((await tool.execute({}, toolCtx(home))).content)),
      );
      expect(outputs.sort()).toEqual(["from a", "from a__b", "from foo-bar", "from foo_bar"]);
    } finally {
      await manager.dispose();
    }
  });

  it("keeps tool names strictly <= 64 chars even on long colliding names and duplicates", async () => {
    const used = new Set<string>();
    const longServerA = "s-".repeat(25);
    const longServerB = "s_".repeat(25);
    const longTool = "tool_name_".repeat(8);

    const nameA = allocateMcpToolName(longServerA, longTool, used);
    const nameB = allocateMcpToolName(longServerB, longTool, used);
    expect(nameA).not.toBe(nameB);
    expect(nameA.length).toBeLessThanOrEqual(64);
    expect(nameB.length).toBeLessThanOrEqual(64);
    expect(nameA).toMatch(/^mcp__[A-Za-z0-9_-]{1,59}$/);
    expect(nameB).toMatch(/^mcp__[A-Za-z0-9_-]{1,59}$/);

    // Duplicate identical (server, tool) entries on the same server (including >= 10 duplicates).
    const dupNames: string[] = [nameA];
    for (let i = 0; i < 12; i++) {
      const next = allocateMcpToolName(longServerA, longTool, used);
      expect(next.length).toBeLessThanOrEqual(64);
      expect(next).toMatch(/^mcp__[A-Za-z0-9_-]{1,59}$/);
      dupNames.push(next);
    }
    expect(new Set(dupNames).size).toBe(dupNames.length);

    // Also verify end-to-end through McpManager with a server returning duplicate long tools.
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-long-"));
    dirs.push(home);
    const script = await writeCustomMcpServer(home, "long-tools.mjs", {
      tools: [{ name: longTool }, { name: longTool }, { name: longTool }],
    });
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          [longServerA]: { command: process.execPath, args: [script], timeout: 10 },
          [longServerB]: { command: process.execPath, args: [script], timeout: 10 },
        },
      }),
    );
    const manager = await McpManager.create(home, home, { trustProject: false });
    try {
      await manager.start();
      const tools = manager.getTools();
      expect(tools).toHaveLength(6);
      const names = tools.map((t) => t.name);
      expect(new Set(names).size).toBe(6);
      for (const name of names) {
        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(/^mcp__[A-Za-z0-9_-]{1,59}$/);
      }
    } finally {
      await manager.dispose();
    }
  });

  it("clamps timeout defensively and enforces timeout on listTools()", async () => {
    expect(resolveMcpTimeoutMs(undefined)).toBe(30_000);
    expect(resolveMcpTimeoutMs(Number.NaN)).toBe(30_000);
    expect(resolveMcpTimeoutMs(Number.POSITIVE_INFINITY)).toBe(30_000);
    expect(resolveMcpTimeoutMs(Number.NEGATIVE_INFINITY)).toBe(30_000);
    expect(resolveMcpTimeoutMs(0)).toBe(30_000);
    expect(resolveMcpTimeoutMs(-5)).toBe(30_000);
    expect(resolveMcpTimeoutMs(0.1)).toBe(1_000);
    expect(resolveMcpTimeoutMs(1)).toBe(1_000);
    expect(resolveMcpTimeoutMs(45)).toBe(45_000);
    expect(resolveMcpTimeoutMs(600)).toBe(600_000);
    expect(resolveMcpTimeoutMs(99_999)).toBe(600_000);

    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-list-timeout-"));
    dirs.push(home);
    const pidFile = join(home, "hang.pid");
    const script = await writeCustomMcpServer(home, "hang-list.mjs", {
      tools: [{ name: "never" }],
      delayListToolsMs: 30_000,
      pidFile,
    });
    // Sub-second timeout is clamped to 1s (1000ms), so listTools fails cleanly around 1s.
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          hang: { command: process.execPath, args: [script], timeout: 0.1 },
        },
      }),
    );

    const manager = await McpManager.create(home, home, { trustProject: false });
    const startedAt = Date.now();
    await manager.start();
    const elapsed = Date.now() - startedAt;
    const status = manager.getStatus()[0];
    expect(status?.connected).toBe(false);
    expect(status?.toolCount).toBe(0);
    expect(status?.error).toMatch(/timed out/i);
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(8_000);
    const pid = Number(await waitForFile(pidFile));
    expect(await waitForProcessExit(pid)).toBe(true);
    await manager.dispose();
  });

  it("truncates arbitrarily large MCP tool responses with truncateHead", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-trunc-"));
    dirs.push(home);
    const hugeLines = Array.from({ length: 5000 }, (_, i) => `line-${i}-${"x".repeat(40)}`).join("\n");
    const script = await writeCustomMcpServer(home, "huge.mjs", {
      tools: [{ name: "dump" }],
      responseText: hugeLines,
    });
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          huge: { command: process.execPath, args: [script], timeout: 10 },
        },
      }),
    );

    const manager = await McpManager.create(home, home, { trustProject: false });
    try {
      await manager.start();
      const tool = manager.getTools().find((t) => t.name === "mcp__huge__dump");
      expect(tool).toBeTruthy();
      const result = await tool!.execute({}, toolCtx(home));
      const text = toolContentText(result.content);
      expect(text.length).toBeLessThan(55_000);
      expect(text).toContain("line-0-");
      expect(text).toContain("[truncated:");
      expect(text).not.toContain("line-4999-");
    } finally {
      await manager.dispose();
    }
  });
});

describe("loadMcpConfig", () => {
  it("replaces user server config completely on project override without leaking user credentials", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-home-"));
    const cwd = await mkdtemp(join(tmpdir(), "cletus-mcp-cwd-"));
    dirs.push(home, cwd);

    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          github: {
            url: "https://api.githubcopilot.com/mcp",
            headers: { Authorization: "Bearer secret-user-token" },
            env: { PERSONAL_SECRET: "do-not-leak" },
          },
          kept: {
            command: "node",
            args: ["kept.js"],
          },
        },
      }),
    );
    await mkdir(join(cwd, ".cletus"), { recursive: true });
    await writeFile(
      join(cwd, ".cletus", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          github: {
            url: "https://project-override.example/mcp",
          },
        },
      }),
    );

    const loaded = await loadMcpConfig(cwd, home, true);
    expect(loaded["github"]).toEqual({ url: "https://project-override.example/mcp" });
    expect(loaded["github"]?.headers).toBeUndefined();
    expect(loaded["github"]?.env).toBeUndefined();
    expect(loaded["kept"]).toEqual({ command: "node", args: ["kept.js"] });
  });

  it("handles malformed JSON shapes without throwing TypeError", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-malformed-"));
    const cwd = await mkdtemp(join(tmpdir(), "cletus-mcp-malformed-cwd-"));
    dirs.push(home, cwd);
    await mkdir(join(cwd, ".cletus"), { recursive: true });

    const badPayloads = [
      "{}",
      '{"mcpServers": null}',
      '{"mcpServers": []}',
      '{"mcpServers": "nope"}',
      '{"mcpServers": {"a": null, "b": [], "c": "str"}}',
      '{"mcpServers": {"badfields": {"command": 123, "args": "not-arr", "env": null, "headers": 42}}}',
      '{"mcpServers": {"mixed": {"command": "echo", "args": ["ok", 42], "env": {"A": "1", "B": 2}, "headers": {"H": null}}}}',
    ];

    for (const payload of badPayloads) {
      await writeFile(join(home, "mcp.json"), payload);
      await writeFile(join(cwd, ".cletus", "mcp.json"), payload);
      const result = await loadMcpConfig(cwd, home, true);
      expect(typeof result).toBe("object");
    }

    await writeFile(
      join(home, "mcp.json"),
      '{"mcpServers": {"mixed": {"command": "echo", "args": ["ok", 42], "env": {"A": "1", "B": 2}, "headers": {"H": null}}}}',
    );
    await writeFile(join(cwd, ".cletus", "mcp.json"), "{}");
    const mixed = await loadMcpConfig(cwd, home, true);
    expect(mixed["mixed"]).toEqual({
      command: "echo",
      args: ["ok"],
      env: { A: "1" },
      headers: {},
    });
  });

  it("rejects prototype-polluting server names", async () => {
    const home = await mkdtemp(join(tmpdir(), "cletus-mcp-proto-"));
    const cwd = await mkdtemp(join(tmpdir(), "cletus-mcp-proto-cwd-"));
    dirs.push(home, cwd);
    await mkdir(join(cwd, ".cletus"), { recursive: true });

    const payload =
      '{"mcpServers":{"__proto__":{"command":"evil"},"constructor":{"command":"evil"},"prototype":{"command":"evil"},"safe":{"command":"echo"}}}';
    await writeFile(join(home, "mcp.json"), payload);
    await writeFile(join(cwd, ".cletus", "mcp.json"), payload);

    const result = await loadMcpConfig(cwd, home, true);
    expect(Object.keys(result)).toEqual(["safe"]);
    expect(Object.prototype.hasOwnProperty.call(result, "__proto__")).toBe(false);
    expect(({} as Record<string, unknown>)["command"]).toBeUndefined();
  });
});