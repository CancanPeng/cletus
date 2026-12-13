import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TuiApp as TuiAppType } from "@cletus/tui";
import { parseCliArgs, helpText } from "../src/cli/args.js";
import { createSlashCommands, type AttachOptions } from "../src/cli/slash-commands.js";
import {
  decideTrust,
  isProjectTrusted,
  projectHasResources,
  readTrust,
  trustFile,
} from "../src/cli/trust.js";
import { createTuiPermissionPolicy } from "../src/cli/tui-runner.js";
import { createDefaultConfig } from "../src/config.js";
import type { ExtensionHost } from "../src/extensions/host.js";
import type { McpManager } from "../src/mcp/manager.js";
import type { ConfirmFn, PermissionDecision } from "../src/permissions/policy.js";
import { realResolve } from "../src/permissions/sandbox.js";
import type { ResourceLoader } from "../src/resources/index.js";
import { SessionManager } from "../src/session/manager.js";
import type { AgentSession } from "../src/session/session.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(prefix = "cletus-cli-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("projectHasResources (H54)", () => {
  it("returns false on a clean directory and unrelated subdirectories", async () => {
    const cwd = await temp();
    expect(await projectHasResources(cwd)).toBe(false);

    await mkdir(join(cwd, ".cletus"), { recursive: true });
    await writeFile(join(cwd, ".cletus", "notes.txt"), "hi");
    await mkdir(join(cwd, ".agents"), { recursive: true });
    await mkdir(join(cwd, ".claude"), { recursive: true });
    expect(await projectHasResources(cwd)).toBe(false);
  });

  const resourceCases: Array<{ label: string; segments: string[]; file?: boolean }> = [
    { label: ".cletus/extensions", segments: [".cletus", "extensions"] },
    { label: ".cletus/skills", segments: [".cletus", "skills"] },
    { label: ".cletus/prompts", segments: [".cletus", "prompts"] },
    { label: ".cletus/agents", segments: [".cletus", "agents"] },
    { label: ".cletus/mcp.json", segments: [".cletus", "mcp.json"], file: true },
    { label: ".agents/skills", segments: [".agents", "skills"] },
    { label: ".claude/skills", segments: [".claude", "skills"] },
  ];

  for (const entry of resourceCases) {
    it(`detects ${entry.label}`, async () => {
      const cwd = await temp();
      const target = join(cwd, ...entry.segments);
      if (entry.file) {
        await mkdir(join(cwd, ...entry.segments.slice(0, -1)), { recursive: true });
        await writeFile(target, "{}");
      } else {
        await mkdir(target, { recursive: true });
      }
      expect(await projectHasResources(cwd)).toBe(true);
    });
  }

  it("detects resources through a symlinked cwd", async () => {
    const base = await temp();
    const realDir = join(base, "real");
    const linkDir = join(base, "link");
    await mkdir(join(realDir, ".cletus", "agents"), { recursive: true });
    await symlink(realDir, linkDir);
    expect(await projectHasResources(linkDir)).toBe(true);
  });
});

describe("trust persistence and canonicalization (H54)", () => {
  it("handles missing, corrupt, null, array, and primitive trust.json safely", async () => {
    const home = await temp("cletus-home-");
    expect(await readTrust(home)).toEqual({});

    for (const payload of ["null", "[]", '["a"]', "true", "42", '"text"', "{bad json"]) {
      await writeFile(trustFile(home), payload, "utf8");
      expect(await readTrust(home)).toEqual({});
    }

    await writeFile(
      trustFile(home),
      '{"/ok": true, "/denied": false, "/bad": "yes", "__proto__": {"polluted": true}}',
      "utf8",
    );
    const parsed = await readTrust(home);
    expect(parsed).toEqual({ "/ok": true, "/denied": false });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("canonicalizes symlinked cwd and trailing slashes to the same trust key", async () => {
    const base = await temp();
    const home = await temp("cletus-home-");
    const realDir = join(base, "real-project");
    const linkA = join(base, "link-a");
    const linkB = join(base, "link-b");
    await mkdir(join(realDir, ".agents", "skills"), { recursive: true });
    await symlink(realDir, linkA);
    await symlink(realDir, linkB);

    const canonical = await realResolve(realDir);
    const confirm = vi.fn(async () => true);

    expect(await decideTrust(`${linkA}/`, home, true, false, confirm)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    const persisted = JSON.parse(await readFile(trustFile(home), "utf8")) as Record<string, boolean>;
    expect(persisted).toEqual({ [canonical]: true });

    // Real path, trailing slash, and another symlink all reuse the canonical entry without prompting.
    expect(await decideTrust(realDir, home, true, false, confirm)).toBe(true);
    expect(await decideTrust(`${realDir}/`, home, true, false, confirm)).toBe(true);
    expect(await decideTrust(linkB, home, false, false, confirm)).toBe(true);
    expect(await isProjectTrusted(linkB, home)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("enforces recorded denial across symlink and canonical paths", async () => {
    const base = await temp();
    const home = await temp("cletus-home-");
    const realDir = join(base, "real-project");
    const linkDir = join(base, "link-project");
    await mkdir(join(realDir, ".claude", "skills"), { recursive: true });
    await symlink(realDir, linkDir);

    const confirm = vi.fn(async () => false);
    expect(await decideTrust(linkDir, home, true, false, confirm)).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    // Accessing via real path must not re-prompt or grant trust.
    expect(await decideTrust(realDir, home, true, false, confirm)).toBe(false);
    expect(await isProjectTrusted(realDir, home)).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("falls back to legacy non-canonical key and migrates it to canonical key", async () => {
    const base = await temp();
    const home = await temp("cletus-home-");
    const realDir = join(base, "real-project");
    const linkDir = join(base, "link-project");
    await mkdir(join(realDir, ".cletus", "agents"), { recursive: true });
    await symlink(realDir, linkDir);

    await writeFile(trustFile(home), JSON.stringify({ [linkDir]: true }), "utf8");
    const canonical = await realResolve(realDir);

    expect(await isProjectTrusted(linkDir, home)).toBe(true);

    const confirm = vi.fn(async () => false);
    expect(await decideTrust(linkDir, home, true, false, confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const migrated = JSON.parse(await readFile(trustFile(home), "utf8")) as Record<string, boolean>;
    expect(migrated).toEqual({ [canonical]: true });
    expect(Object.hasOwn(migrated, linkDir)).toBe(false);
  });

  it("recovers cleanly in decideTrust when trust.json contains null or an array", async () => {
    const cwd = await temp();
    const home = await temp("cletus-home-");
    await mkdir(join(cwd, ".cletus", "prompts"), { recursive: true });
    await writeFile(trustFile(home), "null", "utf8");

    expect(await decideTrust(cwd, home, false, false)).toBe(false);

    await writeFile(trustFile(home), "[]", "utf8");
    const confirm = vi.fn(async () => true);
    expect(await decideTrust(cwd, home, true, false, confirm)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    const canonical = await realResolve(cwd);
    const saved = JSON.parse(await readFile(trustFile(home), "utf8")) as Record<string, boolean>;
    expect(saved).toEqual({ [canonical]: true });
  });
});

describe("TUI permission policy and YOLO toggle (H41)", () => {
  it("restores interactive confirmation after --yolo is turned off with /yolo off", async () => {
    const cwd = await temp();
    const confirm = vi.fn<ConfirmFn>(async (): Promise<PermissionDecision> => "allow");
    const policy = createTuiPermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      confirm,
    });

    // Startup --yolo skips confirmation modals.
    expect((await policy.check("write", { path: "a.txt", content: "one" })).allow).toBe(true);
    expect((await policy.check("bash", { command: "echo hi" })).allow).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    // Disabling YOLO must prompt interactively rather than silently denying.
    policy.setYolo(false);
    const writeAllowed = await policy.check("write", { path: "b.txt", content: "two" });
    expect(writeAllowed.allow).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    // Denials from the confirmation modal are respected.
    confirm.mockResolvedValueOnce("deny");
    const bashDenied = await policy.check("bash", { command: "rm -rf /tmp/x" });
    expect(bashDenied.allow).toBe(false);
    expect(bashDenied.reason).toBe("Denied by user");
    expect(confirm).toHaveBeenCalledTimes(2);

    // Re-enabling YOLO bypasses confirmations again.
    policy.setYolo(true);
    expect((await policy.check("bash", { command: "echo again" })).allow).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("/permissions add reflects live policy.yolo and /fork preserves /yolo off", async () => {
    const cwd = await temp();
    const home = await temp("cletus-home-");
    const config = createDefaultConfig();
    const policy = createTuiPermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: config.permissions.allowWrite,
      yolo: true,
      confirm: async () => "allow",
    });

    const notices: string[] = [];
    const yoloUpdates: boolean[] = [];
    const attachCalls: Array<{ manager: SessionManager; options: AttachOptions | undefined }> = [];

    const manager = await SessionManager.create(cwd, { home });
    await manager.appendMessage({
      role: "user",
      content: "hello",
      timestamp: Date.now(),
    });

    const fakeApp = {
      notify: (text: string) => notices.push(text),
      setYolo: (enabled: boolean) => yoloUpdates.push(enabled),
      clearTranscript: () => undefined,
      select: async (_title: string, items: Array<{ label: string; value: string }>) =>
        items[0]?.value,
    } as unknown as TuiAppType;

    const fakeSession = {
      manager,
      agent: { state: { isStreaming: false }, queuedMessageCount: 0 },
    } as unknown as AgentSession;

    const fakeResources = { cached: undefined } as unknown as ResourceLoader;
    const fakeMcp = { getStatus: () => [] } as unknown as McpManager;
    const fakeExtensions = { getCommands: () => [] } as unknown as ExtensionHost;

    const { commands } = createSlashCommands({
      cwd,
      home,
      config,
      auth: { keys: {} },
      resources: fakeResources,
      mcp: fakeMcp,
      extensions: fakeExtensions,
      policy,
      getApp: () => fakeApp,
      getSession: () => fakeSession,
      attach: async (nextManager, options) => {
        attachCalls.push({ manager: nextManager, options });
      },
      renderHistory: () => undefined,
      refreshHeader: async () => undefined,
      updateTheme: async () => undefined,
      getLastDuration: () => undefined,
      startConversation: () => Date.now(),
    });

    const findCmd = (name: string) => {
      const cmd = commands.find((c) => c.name === name);
      if (!cmd) throw new Error(`Missing command: ${name}`);
      return cmd;
    };

    // Turn YOLO off, then add a permission rule — notice must NOT claim yolo is enabled.
    await findCmd("yolo").run("off");
    expect(policy.yolo).toBe(false);
    expect(yoloUpdates).toEqual([false]);

    await findCmd("permissions").run("add src/**");
    expect(notices.at(-1)).toBe("Allowed writes: src/**");

    // /fork must NOT request restoring startup YOLO mode.
    await findCmd("fork").run("");
    expect(attachCalls).toHaveLength(1);
    expect(attachCalls[0]?.options?.restoreStartupYolo).toBeUndefined();

    // /new requests restoring startup YOLO mode (matching README).
    await findCmd("new").run("");
    expect(attachCalls).toHaveLength(2);
    expect(attachCalls[1]?.options?.restoreStartupYolo).toBe(true);

    // Turn YOLO on, then add another rule — notice reflects live policy.yolo.
    await findCmd("yolo").run("on");
    expect(policy.yolo).toBe(true);
    await findCmd("permissions").run("add docs/**");
    expect(notices.at(-1)).toBe("Allowed writes: docs/** (yolo is enabled)");
  });
});

describe("CLI arg parsing", () => {
  it("parses options and joins positional prompt words", () => {
    const parsed = parseCliArgs([
      "-p",
      "--yolo",
      "--trust",
      "--no-extensions",
      "--model",
      "openai/gpt-5",
      "--max-turns",
      "25",
      "hello",
      "world",
    ]);
    expect(parsed.print).toBe(true);
    expect(parsed.yolo).toBe(true);
    expect(parsed.trust).toBe(true);
    expect(parsed.noExtensions).toBe(true);
    expect(parsed.model).toBe("openai/gpt-5");
    expect(parsed.maxTurns).toBe("25");
    expect(parsed.prompt).toBe("hello world");
    expect(helpText()).toContain("Usage: cletus [prompt] [options]");
  });
});
