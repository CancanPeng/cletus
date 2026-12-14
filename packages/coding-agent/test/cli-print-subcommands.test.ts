import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@cletus/agent";
import type { Model } from "@cletus/ai";
import {
  EXIT_CODE_TURN_LIMIT,
  runPrint,
  serializeEvent,
} from "../src/cli/print.js";
import {
  mcpCommand,
  parseMcpAddArgs,
  permissionsCommand,
  skillsCommand,
} from "../src/cli/subcommands.js";
import { patchConfigFile, type CliSignal, type SignalTarget } from "../src/cli/helpers.js";
import { decideTrust } from "../src/cli/trust.js";
import { configPath, createDefaultConfig, loadConfig } from "../src/config.js";
import type { ExtensionHost } from "../src/extensions/host.js";
import type { McpManager } from "../src/mcp/manager.js";
import type { ResourceLoader } from "../src/resources/index.js";
import { SessionManager, sessionDir } from "../src/session/manager.js";
import type { AgentSession } from "../src/session/session.js";

const execFileAsync = promisify(execFile);

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(prefix = "cletus-cli-ps-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeSignalTarget(): SignalTarget & { emitSignal: (sig: CliSignal) => void } {
  const emitter = new EventEmitter();
  return {
    on: (sig, fn) => emitter.on(sig, fn),
    off: (sig, fn) => emitter.off(sig, fn),
    emitSignal: (sig) => {
      emitter.emit(sig);
    },
  };
}

const TEST_MODEL: Model = {
  id: "test-model",
  ref: "openai/test-model",
  name: "Test Model",
  provider: "openai",
  baseUrl: "http://127.0.0.1:1/v1",
  contextWindow: 128000,
  maxOutputTokens: 4096,
};

describe("cletus mcp add parsing & mcp list trust (H49, Low)", () => {
  it("splits at -- so server flags are never parsed as cletus flags", () => {
    const parsed = parseMcpAddArgs([
      "my-srv",
      "--",
      "npx",
      "-y",
      "mcp-srv",
      "--local",
      "--url",
      "http://ignored.example",
      "--header",
      "X-Ignored=1",
    ]);
    expect(parsed).toEqual({
      name: "my-srv",
      local: false,
      headers: {},
      commandArgs: [
        "npx",
        "-y",
        "mcp-srv",
        "--local",
        "--url",
        "http://ignored.example",
        "--header",
        "X-Ignored=1",
      ],
    });
  });

  it("never confuses <name> with --url value, --header value, or server command", () => {
    expect(
      parseMcpAddArgs([
        "--url",
        "https://mcp.example.com/sse",
        "--header",
        "Authorization=Bearer secret",
        "--header",
        "X-Env=prod",
        "remote-srv",
      ]),
    ).toEqual({
      name: "remote-srv",
      local: false,
      url: "https://mcp.example.com/sse",
      headers: { Authorization: "Bearer secret", "X-Env": "prod" },
      commandArgs: [],
    });

    // Missing <name> before -- must NOT treat "npx" as the server name.
    expect(() => parseMcpAddArgs(["--", "npx", "server"])).toThrow(/Usage: cletus mcp add/);
    // Missing <name> with --url must NOT treat the URL as the server name.
    expect(() => parseMcpAddArgs(["--url", "https://mcp.example.com"])).toThrow(
      /Usage: cletus mcp add/,
    );
    // Missing <name> with --header + --url must NOT treat the header value as the server name.
    expect(() =>
      parseMcpAddArgs(["--header", "A=B", "--url", "https://mcp.example.com"]),
    ).toThrow(/Usage: cletus mcp add/);
    // Combining --url and command after -- is rejected.
    expect(() =>
      parseMcpAddArgs(["srv", "--url", "https://mcp.example.com", "--", "node", "s.js"]),
    ).toThrow(/not both/);
    // Prototype-polluting names are rejected.
    expect(() => parseMcpAddArgs(["__proto__", "--", "node", "s.js"])).toThrow(
      /Invalid MCP server name/,
    );
  });

  it("mcp add writes global vs local mcp.json based only on --local before --", async () => {
    const cwd = await temp("cletus-mcp-cwd-");
    const home = await temp("cletus-mcp-home-");

    // --local appears AFTER --, so it belongs to the server command and writes to global home/mcp.json.
    await mcpCommand(["add", "glob", "--", "npx", "srv", "--local", "--url", "http://x"], {
      cwd,
      home,
    });
    const globalCfg = JSON.parse(await readFile(join(home, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command?: string; args?: string[]; url?: string }>;
    };
    expect(globalCfg.mcpServers["glob"]).toEqual({
      command: "npx",
      args: ["srv", "--local", "--url", "http://x"],
    });
    await expect(readFile(join(cwd, ".cletus", "mcp.json"), "utf8")).rejects.toThrow();

    // --local appears BEFORE --, so it writes to project .cletus/mcp.json.
    await mcpCommand(["add", "--local", "proj", "--", "node", "local.js"], { cwd, home });
    const localCfg = JSON.parse(await readFile(join(cwd, ".cletus", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command?: string; args?: string[] }>;
    };
    expect(localCfg.mcpServers["proj"]).toEqual({
      command: "node",
      args: ["local.js"],
    });
  });

  it("mcp list respects project trust (excludes untrusted project .cletus/mcp.json)", async () => {
    const cwd = await temp("cletus-mcp-trust-cwd-");
    const home = await temp("cletus-mcp-trust-home-");

    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({ mcpServers: { globalSrv: { command: "echo", args: ["g"] } } }),
      "utf8",
    );
    await mkdir(join(cwd, ".cletus"), { recursive: true });
    await writeFile(
      join(cwd, ".cletus", "mcp.json"),
      JSON.stringify({ mcpServers: { projectSrv: { command: "echo", args: ["p"] } } }),
      "utf8",
    );

    // Untrusted project: only globalSrv is listed.
    let out = "";
    await mcpCommand(["list"], { cwd, home, stdout: (s) => (out += s) });
    expect(out).toContain("globalSrv");
    expect(out).not.toContain("projectSrv");

    // Trust project and list again: both globalSrv and projectSrv appear.
    await decideTrust(cwd, home, true, false, async () => true);
    out = "";
    await mcpCommand(["list"], { cwd, home, stdout: (s) => (out += s) });
    expect(out).toContain("globalSrv");
    expect(out).toContain("projectSrv");
  });
});

describe("patchConfigFile and subcommand config patching (H46)", () => {
  it("patches only the target field on top of freshly read disk config and preserves external edits", async () => {
    const home = await temp("cletus-patch-home-");
    const initial = createDefaultConfig();
    initial.maxTurns = 777;
    initial.tui.theme = "dark";
    await writeFile(configPath(home), JSON.stringify(initial, null, 2), "utf8");

    // Simulate concurrent external edit changing maxTurns and defaultModel.
    const edited = await loadConfig(home);
    edited.maxTurns = 999;
    edited.defaultModel = "openai/custom";
    await writeFile(configPath(home), JSON.stringify(edited, null, 2), "utf8");

    await patchConfigFile(home, (disk) => {
      disk.tui.theme = "light";
    });

    const onDisk = await loadConfig(home);
    expect(onDisk.tui.theme).toBe("light");
    expect(onDisk.maxTurns).toBe(999);
    expect(onDisk.defaultModel).toBe("openai/custom");
  });

  it("serializes concurrent patchConfigFile writes without losing updates", async () => {
    const home = await temp("cletus-patch-race-");
    await loadConfig(home);

    await Promise.all([
      patchConfigFile(home, (disk) => {
        disk.tui.theme = "tokyo-night";
      }),
      patchConfigFile(home, (disk) => {
        disk.skillOverrides["alpha"] = "off";
      }),
      patchConfigFile(home, (disk) => {
        disk.agentOverrides["coder"] = "off";
      }),
      patchConfigFile(home, (disk) => {
        disk.permissions.allowWrite.push("src/**");
      }),
    ]);

    const onDisk = await loadConfig(home);
    expect(onDisk.tui.theme).toBe("tokyo-night");
    expect(onDisk.skillOverrides["alpha"]).toBe("off");
    expect(onDisk.agentOverrides["coder"]).toBe("off");
    expect(onDisk.permissions.allowWrite).toContain("src/**");
  });

  it("permissionsCommand and skillsCommand patch disk config without clobbering maxTurns", async () => {
    const cwd = await temp("cletus-sub-cwd-");
    const home = await temp("cletus-sub-home-");
    const cfg = createDefaultConfig();
    cfg.maxTurns = 888;
    await writeFile(configPath(home), JSON.stringify(cfg, null, 2), "utf8");

    await mkdir(join(home, "skills", "demo"), { recursive: true });
    await writeFile(
      join(home, "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\nbody\n",
      "utf8",
    );

    let out = "";
    await permissionsCommand(["add", "docs/**"], { cwd, home, stdout: (s) => (out += s) });
    await skillsCommand(["disable", "demo"], { cwd, home, stdout: (s) => (out += s) });

    const onDisk = await loadConfig(home);
    expect(onDisk.maxTurns).toBe(888);
    expect(onDisk.permissions.allowWrite).toEqual(["docs/**"]);
    expect(onDisk.skillOverrides["demo"]).toBe("off");
  });
});

describe("serializeEvent ancestor stack & BigInt (Medium)", () => {
  it("preserves shared non-circular references, marks cycles, and stringifies BigInt", () => {
    const shared = { count: 42n, label: "ok" };
    const cyclic: Record<string, unknown> = { name: "node" };
    cyclic["self"] = cyclic;

    const payload = {
      type: "custom",
      first: shared,
      second: shared,
      arr: [shared, shared],
      cyclic,
      big: 9007199254740993123456n,
      fn: () => 1,
    };

    const json = serializeEvent(payload);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed["first"]).toEqual({ count: "42", label: "ok" });
    expect(parsed["second"]).toEqual({ count: "42", label: "ok" });
    expect(parsed["arr"]).toEqual([
      { count: "42", label: "ok" },
      { count: "42", label: "ok" },
    ]);
    expect(parsed["cyclic"]).toEqual({ name: "node", self: "[circular]" });
    expect(parsed["big"]).toBe("9007199254740993123456");
    expect(parsed["fn"]).toBe("[unserializable]");
  });
});

describe("runPrint JSONL, multi-turn text, signals, and turn limit (H50, Medium)", () => {
  function makeDeps(events: AgentEvent[], finalText: string) {
    let listener: ((event: AgentEvent) => void) | undefined;
    const disposeSession = vi.fn(async () => undefined);
    const abortSession = vi.fn();
    const fakeSession = {
      subscribe: (fn: (event: AgentEvent) => void) => {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      prompt: async () => {
        for (const event of events) listener?.(event);
      },
      getLastAssistantText: () => finalText,
      abort: abortSession,
      dispose: disposeSession,
    } as unknown as AgentSession;

    const fakeMcp = {
      start: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    } as unknown as McpManager;
    const fakeResources = { cached: undefined } as unknown as ResourceLoader;
    const fakeExtensions = {} as unknown as ExtensionHost;
    return { fakeSession, fakeMcp, fakeResources, fakeExtensions, disposeSession, abortSession };
  }

  it("emits strict JSONL with no trailing blank line in --json mode (H50)", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();
    const { fakeSession, fakeMcp, fakeResources, fakeExtensions } = makeDeps(
      [
        { type: "agent_start" },
        { type: "turn_start", turn: 1 },
        {
          type: "turn_end",
          message: {
            role: "assistant",
            provider: "openai",
            model: "test-model",
            content: [{ type: "text", text: "hi" }],
            stopReason: "stop",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
            timestamp: 1,
          },
          toolResults: [],
        },
        { type: "agent_end", messages: [] },
      ],
      "hi",
    );

    let out = "";
    const code = await runPrint({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: TEST_MODEL,
      manager,
      resources: fakeResources,
      mcp: fakeMcp,
      extensions: fakeExtensions,
      prompt: "hello",
      json: true,
      yolo: true,
      signalTarget: makeSignalTarget(),
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => undefined,
      createSession: async () => fakeSession,
    });

    expect(code).toBe(0);
    expect(out.endsWith("\n")).toBe(true);
    expect(out.endsWith("\n\n")).toBe(false);
    const lines = out.slice(0, -1).split("\n");
    expect(lines.length).toBe(5);
    for (const line of lines) {
      expect(line.trim().length).toBeGreaterThan(0);
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(JSON.parse(lines.at(-1)!)).toEqual({ type: "result", text: "hi", stopReason: "stop" });
  });

  it("plain -p resets streamed text per assistant message so non-streamed final turn is not dropped (H50)", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const turn1Msg = {
      role: "assistant" as const,
      provider: "openai",
      model: "test-model",
      content: [{ type: "text" as const, text: "Checking..." }],
      stopReason: "toolUse" as const,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      timestamp: 1,
    };
    const turn2Msg = {
      role: "assistant" as const,
      provider: "openai",
      model: "test-model",
      content: [{ type: "text" as const, text: "Final answer" }],
      stopReason: "stop" as const,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      timestamp: 2,
    };

    const { fakeSession, fakeMcp, fakeResources, fakeExtensions } = makeDeps(
      [
        { type: "turn_start", turn: 1 },
        { type: "message_start", message: turn1Msg },
        { type: "message_update", message: turn1Msg, delta: { type: "text", text: "Checking..." } },
        { type: "message_end", message: turn1Msg },
        { type: "turn_end", message: turn1Msg, toolResults: [] },
        // Turn 2 emits message_start + message_end with NO text delta (non-streamed final turn).
        { type: "turn_start", turn: 2 },
        { type: "message_start", message: turn2Msg },
        { type: "message_end", message: turn2Msg },
        { type: "turn_end", message: turn2Msg, toolResults: [] },
      ],
      "Final answer",
    );

    let out = "";
    const code = await runPrint({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: TEST_MODEL,
      manager,
      resources: fakeResources,
      mcp: fakeMcp,
      extensions: fakeExtensions,
      prompt: "run",
      json: false,
      yolo: true,
      signalTarget: makeSignalTarget(),
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => undefined,
      createSession: async () => fakeSession,
    });

    expect(code).toBe(0);
    expect(out).toBe("Checking...Final answer\n");
  });

  it("returns EXIT_CODE_TURN_LIMIT (non-zero) when stopped by the turn limit", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    const { fakeSession, fakeMcp, fakeResources, fakeExtensions } = makeDeps(
      [{ type: "turn_limit", turns: 5, autoContinues: 0, continuing: false }],
      "",
    );

    let err = "";
    const code = await runPrint({
      cwd,
      home,
      config,
      maxTurnsOverride: 5,
      auth: { keys: {} },
      model: TEST_MODEL,
      manager,
      resources: fakeResources,
      mcp: fakeMcp,
      extensions: fakeExtensions,
      prompt: "loop",
      json: false,
      yolo: true,
      signalTarget: makeSignalTarget(),
      stdout: () => undefined,
      stderr: (chunk) => {
        err += chunk;
      },
      createSession: async (sessionOpts) => {
        expect(sessionOpts.maxTurnsOverride).toBe(5);
        expect(config.maxTurns).toBe(500);
        return fakeSession;
      },
    });

    expect(code).toBe(EXIT_CODE_TURN_LIMIT);
    expect(code).not.toBe(0);
    expect(err).toContain("[turn limit]");
  });

  it("registers signal handlers BEFORE mcp.start() and returns 143 on SIGTERM / 130 on SIGINT", async () => {
    const cwd = await temp();
    const home = await temp();
    const manager = await SessionManager.create(cwd, { home });
    const config = createDefaultConfig();

    // Case 1: SIGTERM arrives during await mcp.start() -> aborts MCP, never calls session.prompt(), exits 143.
    const signals1 = makeSignalTarget();
    const mcpGate = Promise.withResolvers<void>();
    const mcpDispose = vi.fn(async () => {
      mcpGate.resolve();
    });
    const createSessionSpy = vi.fn();
    const run1 = runPrint({
      cwd,
      home,
      config,
      auth: { keys: {} },
      model: TEST_MODEL,
      manager,
      resources: { cached: undefined } as unknown as ResourceLoader,
      mcp: {
        start: () => mcpGate.promise,
        dispose: mcpDispose,
      } as unknown as McpManager,
      extensions: {} as unknown as ExtensionHost,
      prompt: "hello",
      json: false,
      yolo: true,
      signalTarget: signals1,
      stdout: () => undefined,
      stderr: () => undefined,
      createSession: createSessionSpy,
    });
    signals1.emitSignal("SIGTERM");
    expect(await run1).toBe(143);
    expect(mcpDispose).toHaveBeenCalledTimes(1);
    expect(createSessionSpy).not.toHaveBeenCalled();

    // Case 2: SIGINT arrives during session.prompt() -> aborts session, exits 130; SIGTERM exits 143.
    for (const [sig, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const signals = makeSignalTarget();
      const promptGate = Promise.withResolvers<void>();
      let listener: ((event: AgentEvent) => void) | undefined;
      const abort = vi.fn(() => {
        listener?.({
          type: "turn_end",
          message: {
            role: "assistant",
            provider: "openai",
            model: "test-model",
            content: [],
            stopReason: "aborted",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            timestamp: 1,
          },
          toolResults: [],
        });
        promptGate.resolve();
      });
      const dispose = vi.fn(async () => undefined);
      const fakeSession = {
        subscribe: (fn: (event: AgentEvent) => void) => {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
        prompt: () => {
          signals.emitSignal(sig);
          return promptGate.promise;
        },
        getLastAssistantText: () => "",
        abort,
        dispose,
      } as unknown as AgentSession;

      const code = await runPrint({
        cwd,
        home,
        config,
        auth: { keys: {} },
        model: TEST_MODEL,
        manager,
        resources: { cached: undefined } as unknown as ResourceLoader,
        mcp: {
          start: async () => undefined,
          dispose: async () => undefined,
        } as unknown as McpManager,
        extensions: {} as unknown as ExtensionHost,
        prompt: "hi",
        json: false,
        yolo: true,
        signalTarget: signals,
        stdout: () => undefined,
        stderr: () => undefined,
        createSession: async () => fakeSession,
      });

      expect(code).toBe(expectedCode);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
    }
  });
});

describe("CLI entry exit codes and pre-session prompt validation", () => {
  it("exits with code 2 on unknown flag (ERR_PARSE_ARGS_*) and creates no session file on missing prompt", async () => {
    const cwd = await temp("cletus-bin-cwd-");
    const home = await temp("cletus-bin-home-");
    const cliDist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

    // 1. Unknown option -> exit code 2 (not 1)
    let exitCode = 0;
    try {
      await execFileAsync(process.execPath, ["--experimental-ffi", cliDist, "--totally-unknown"], {
        cwd,
        env: { ...process.env, CLETUS_HOME: home },
      });
    } catch (error) {
      exitCode = (error as { code?: number }).code ?? 0;
    }
    expect(exitCode).toBe(2);

    // 2. Missing prompt with -p -> exit code 2 and NO empty .jsonl session file created
    const cfg = createDefaultConfig();
    cfg.models.push({
      id: "gpt-test",
      ref: "openai/gpt-test",
      name: "GPT Test",
      provider: "openai",
      contextWindow: 128000,
      maxOutputTokens: 4096,
    });
    cfg.defaultModel = "openai/gpt-test";
    await writeFile(configPath(home), JSON.stringify(cfg, null, 2), "utf8");

    let missingPromptCode = 0;
    try {
      await execFileAsync(process.execPath, ["--experimental-ffi", cliDist, "-p"], {
        cwd,
        env: { ...process.env, CLETUS_HOME: home },
      });
    } catch (error) {
      missingPromptCode = (error as { code?: number }).code ?? 0;
    }
    expect(missingPromptCode).toBe(2);

    const sessionsPath = sessionDir(cwd, home);
    const files = await readdir(sessionsPath).catch(() => [] as string[]);
    expect(files.filter((f) => f.endsWith(".jsonl"))).toEqual([]);
  });
});
