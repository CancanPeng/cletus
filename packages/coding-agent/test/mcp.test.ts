import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolContentText } from "@cletus/ai";
import { loadMcpConfig } from "../src/mcp/config.js";
import { McpManager } from "../src/mcp/manager.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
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
    const result = await tool!.execute(
      { text: "hi" },
      {
        cwd: home,
        toolCallId: "1",
        signal: new AbortController().signal,
        onUpdate: () => undefined,
      },
    );
    expect(toolContentText(result.content)).toBe("echo: hi");
    await manager.dispose();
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