import { mkdtemp, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionPolicy, type PermissionSnapshot } from "../src/permissions/policy.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-perm-"));
  dirs.push(dir);
  return dir;
}

describe("permission policy", () => {
  it("allows reads inside cwd and rejects traversal and symlink escapes", async () => {
    const cwd = await temp();
    const outside = await temp();
    await writeFile(join(cwd, "inside.txt"), "ok");
    await writeFile(join(outside, "outside.txt"), "no");
    await symlink(join(outside, "outside.txt"), join(cwd, "link.txt"));
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    await expect(policy.resolveRead("inside.txt")).resolves.toContain("inside.txt");
    await expect(policy.resolveRead("../outside.txt")).rejects.toThrow("outside allowed roots");
    await expect(policy.resolveRead("link.txt")).rejects.toThrow("outside allowed roots");
  });

  it("requires confirmation for web search unless yolo", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("web_search", { query: "hello" })).allow).toBe(false);
    policy.setYolo(true);
    expect((await policy.check("web_search", { query: "hello" })).allow).toBe(true);
  });

  it("requires confirmation for parallel curl", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    expect(
      (await policy.check("curl", { urls: ["https://example.com"] })).allow,
    ).toBe(false);
    policy.setYolo(true);
    expect(
      (await policy.check("curl", { urls: ["https://example.com"] })).allow,
    ).toBe(true);
  });

  it("toggles yolo mode at runtime", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "a.txt", content: "x" })).allow).toBe(false);
    policy.setYolo(true);
    expect(policy.yolo).toBe(true);
    expect((await policy.check("write", { path: "a.txt", content: "x" })).allow).toBe(true);
    policy.setYolo(false);
    expect((await policy.check("write", { path: "a.txt", content: "x" })).allow).toBe(false);
  });

  it("updates the persistent write allowlist at runtime", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(false);
    policy.setAllowWrite(["src/**"]);
    expect((await policy.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "other/a.ts", content: "x" })).allow).toBe(false);
    policy.setAllowWrite([]);
    expect((await policy.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(false);
  });

  it("rejects .git writes and non-interactive writes without yolo", async () => {
    const cwd = await temp();
    await mkdir(join(cwd, ".git"), { recursive: true });
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    await expect(policy.resolveWrite(".git/config")).rejects.toThrow("Refusing to modify .git");
    const denied = await policy.check("write", { path: "a.txt", content: "x" });
    expect(denied.allow).toBe(false);
    const yolo = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    expect((await yolo.check("write", { path: "a.txt", content: "x" })).allow).toBe(true);
  });

  it("does not leak allowlist matches across path boundaries", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["src/**"],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "srcfile.txt", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "src2/a.ts", content: "x" })).allow).toBe(false);
  });

  it("matches allowlist patterns through symlinked directories", async () => {
    const cwd = await temp();
    const real = join(cwd, "real");
    await mkdir(real, { recursive: true });
    await symlink(real, join(cwd, "src"));
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["src/**"],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "real/a.ts", content: "x" })).allow).toBe(true);
  });

  it("refuses .git writes regardless of path casing", async () => {
    const cwd = await temp();
    await mkdir(join(cwd, ".git"), { recursive: true });
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    await expect(policy.resolveWrite(".GIT/config")).rejects.toThrow("Refusing to modify .git");
    await expect(policy.resolveWrite(".Git/HEAD")).rejects.toThrow("Refusing to modify .git");
  });

  it("confirms extension tools instead of rejecting them as unknown", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("my_extension_tool", {})).reason).toContain("Unknown tool");
    policy.setExtraTools(["my_extension_tool"]);
    const denied = await policy.check("my_extension_tool", {});
    expect(denied.allow).toBe(false);
    expect(denied.reason).toContain("--yolo");
    policy.setYolo(true);
    expect((await policy.check("my_extension_tool", {})).allow).toBe(true);
  });

  it("includes curl headers in the session grant", async () => {
    const cwd = await temp();
    const summaries: string[] = [];
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async (req) => {
        summaries.push(req.summary);
        return "session";
      },
    });
    const urls = ["https://example.com"];
    expect((await policy.check("curl", { urls })).allow).toBe(true);
    // Same URLs without headers: granted.
    expect((await policy.check("curl", { urls })).allow).toBe(true);
    expect(summaries).toHaveLength(1);
    // Adding headers must re-prompt.
    expect((await policy.check("curl", { urls, headers: { Authorization: "Bearer x" } })).allow).toBe(true);
    expect(summaries).toHaveLength(2);
    expect(summaries[1]).toContain("Authorization");
  });

  const DENY_COPY =
    "Denied: write not covered by inherited grants or permissions rules (approve it in the main session, add a permissions rule via /permissions add in the TUI or cletus permissions add on the CLI, or use --yolo)";

  it("snapshot round-trips session grants into a new policy", async () => {
    const cwd = await temp();
    const parent = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["src/**"],
      yolo: false,
      interactive: true,
      confirm: async () => "session",
    });
    parent.setExtraTools(["ext_tool"]);
    expect((await parent.check("write", { path: "notes.txt", content: "x" })).allow).toBe(true);
    expect((await parent.check("bash", { command: "pnpm test" })).allow).toBe(true);
    expect((await parent.check("web_search", { query: "hello" })).allow).toBe(true);
    expect((await parent.check("curl", { urls: ["https://example.com"] })).allow).toBe(true);
    expect((await parent.check("mcp__srv__tool", {})).allow).toBe(true);
    expect((await parent.check("ext_tool", {})).allow).toBe(true);

    const child = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: parent.snapshot(),
    });
    expect((await child.check("write", { path: "notes.txt", content: "x" })).allow).toBe(true);
    expect((await child.check("bash", { command: "pnpm test" })).allow).toBe(true);
    expect((await child.check("web_search", { query: "hello" })).allow).toBe(true);
    expect((await child.check("curl", { urls: ["https://example.com"] })).allow).toBe(true);
    expect((await child.check("mcp__srv__tool", {})).allow).toBe(true);
    expect((await child.check("ext_tool", {})).allow).toBe(true);
    expect((await child.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(true);
  });

  it("snapshot is a copy, not a live reference", async () => {
    const cwd = await temp();
    const parent = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => "session",
    });
    expect((await parent.check("bash", { command: "pnpm test" })).allow).toBe(true);
    const child = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: parent.snapshot(),
    });
    expect((await parent.check("bash", { command: "pnpm build" })).allow).toBe(true);
    expect((await child.check("bash", { command: "pnpm build" })).allow).toBe(false);
    expect((await child.check("bash", { command: "pnpm test" })).allow).toBe(true);
  });

  it("inherit never makes a child interactive", async () => {
    const cwd = await temp();
    const parent = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => "allow",
    });
    const child = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: parent.snapshot(),
    });
    const denied = await child.check("write", { path: "ungranted.txt", content: "x" });
    expect(denied.allow).toBe(false);
    expect(denied.reason).toBe(DENY_COPY);
  });

  it("deny copy is actionable", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
    });
    const denied = await policy.check("bash", { command: "ls" });
    expect(denied.allow).toBe(false);
    expect(denied.reason).toContain("bash");
    expect(denied.reason).toContain("cletus permissions add");
    expect(denied.reason).toContain("--yolo");
  });

  it("readOnly denies mutating and delegating tools even with yolo and propagates via snapshot", async () => {
    const cwd = await temp();
    await writeFile(join(cwd, "a.txt"), "ok");
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["**"],
      yolo: true,
      interactive: false,
      readOnly: true,
    });
    policy.setExtraTools(["ext_tool"]);
    const blockedCases = [
      ["write", { path: "a.txt", content: "x" }],
      ["edit", { path: "a.txt", edits: [] }],
      ["bash", { command: "ls" }],
      ["mcp__srv__mutate", { action: "delete" }],
      ["ext_tool", { value: 1 }],
      ["task", { description: "sub", prompt: "do stuff" }],
    ] as const;
    for (const [tool, args] of blockedCases) {
      const denied = await policy.check(tool, args as Record<string, unknown>);
      expect(denied.allow, `expected ${tool} to be denied`).toBe(false);
      expect(denied.reason).toBe("Denied: agent is read-only");
    }
    // Read-only exploration tools (and explore's curl/web_search) remain compatible.
    expect((await policy.check("read", { path: "a.txt" })).allow).toBe(true);
    expect((await policy.check("curl", { urls: ["https://example.com"] })).allow).toBe(true);
    expect((await policy.check("web_search", { query: "docs" })).allow).toBe(true);

    // readOnly MUST propagate through snapshots so children cannot escape it.
    const snap = policy.snapshot();
    expect(snap.readOnly).toBe(true);
    const child = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
      readOnly: false,
      inherit: snap,
    });
    for (const [tool, args] of blockedCases) {
      const denied = await child.check(tool, args as Record<string, unknown>);
      expect(denied.allow, `expected inherited child to deny ${tool}`).toBe(false);
      expect(denied.reason).toBe("Denied: agent is read-only");
    }
  });

  it("readOnly denies inherited session grants for mcp and extraTools", async () => {
    const cwd = await temp();
    const parent = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => "session",
    });
    parent.setExtraTools(["ext_tool"]);
    expect((await parent.check("mcp__srv__tool", {})).allow).toBe(true);
    expect((await parent.check("ext_tool", {})).allow).toBe(true);
    expect((await parent.check("bash", { command: "echo hi" })).allow).toBe(true);
    expect((await parent.check("curl", { urls: ["https://example.com"] })).allow).toBe(true);
    expect((await parent.check("web_search", { query: "ts" })).allow).toBe(true);

    const roChild = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: parent.snapshot(),
      readOnly: true,
    });
    expect((await roChild.check("mcp__srv__tool", {})).allow).toBe(false);
    expect((await roChild.check("ext_tool", {})).allow).toBe(false);
    expect((await roChild.check("bash", { command: "echo hi" })).allow).toBe(false);
    expect((await roChild.check("task", { description: "d", prompt: "p" })).allow).toBe(false);
    expect((await roChild.check("curl", { urls: ["https://example.com"] })).allow).toBe(true);
    expect((await roChild.check("web_search", { query: "ts" })).allow).toBe(true);
  });

  it("treats legacy snapshots without readOnly as non-read-only", async () => {
    const cwd = await temp();
    const legacySnapshot: PermissionSnapshot = {
      allowWrite: ["**"],
      yolo: false,
      readOnlyRoots: [],
      sessionPaths: [],
      sessionCommands: [],
      sessionMcpTools: [],
      sessionSearches: [],
      sessionCurls: [],
      sessionExtraTools: [],
      extraTools: [],
    };
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: legacySnapshot,
    });
    expect((await policy.check("write", { path: "a.txt", content: "x" })).allow).toBe(true);
    expect((await policy.check("task", { description: "d", prompt: "p" })).allow).toBe(true);
  });

  it("allow-once prompts again and does not persist to session or snapshot, while session does", async () => {
    const cwd = await temp();
    let calls = 0;
    const allowOnce = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => {
        calls += 1;
        return "allow";
      },
    });
    allowOnce.setExtraTools(["ext_tool"]);

    const cases: Array<[string, Record<string, unknown>]> = [
      ["write", { path: "once.txt", content: "x" }],
      ["bash", { command: "echo once" }],
      ["mcp__srv__tool", {}],
      ["curl", { urls: ["https://example.com"] }],
      ["web_search", { query: "once" }],
      ["ext_tool", {}],
    ];

    for (const [tool, args] of cases) {
      const before = calls;
      expect((await allowOnce.check(tool, args)).allow).toBe(true);
      expect((await allowOnce.check(tool, args)).allow).toBe(true);
      expect(calls - before, `${tool} should prompt on both allow-once calls`).toBe(2);
    }

    // One-time grants must not populate snapshot or flow to children.
    const childFromOnce = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: allowOnce.snapshot(),
    });
    for (const [tool, args] of cases) {
      expect((await childFromOnce.check(tool, args)).allow, `${tool} must not leak via snapshot`).toBe(false);
    }

    // Session grants cache on 2nd call and propagate via snapshot.
    let sessionCalls = 0;
    const allowSession = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: true,
      confirm: async () => {
        sessionCalls += 1;
        return "session";
      },
    });
    allowSession.setExtraTools(["ext_tool"]);

    for (const [tool, args] of cases) {
      const before = sessionCalls;
      expect((await allowSession.check(tool, args)).allow).toBe(true);
      expect((await allowSession.check(tool, args)).allow).toBe(true);
      expect(sessionCalls - before, `${tool} should cache after session approval`).toBe(1);
    }

    const childFromSession = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: allowSession.snapshot(),
    });
    for (const [tool, args] of cases) {
      expect((await childFromSession.check(tool, args)).allow, `${tool} should propagate via snapshot`).toBe(true);
    }
  });

  it("does not widen allowWrite when a symlink prefix points to cwd, an ancestor, or outside", async () => {
    const parentDir = await temp();
    const cwd = join(parentDir, "workspace");
    const outside = await temp();
    await mkdir(join(cwd, "sub"), { recursive: true });
    await symlink(cwd, join(cwd, "self"));
    await symlink(parentDir, join(cwd, "up"));
    await symlink(outside, join(cwd, "ext"));

    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["self/**", "up/**", "ext/**"],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "secret.txt", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "sub/secret.txt", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "ext/leak.txt", content: "x" })).allow).toBe(false);
  });

  it("does not expand root-anchored allowWrite patterns like /*.ts to process.cwd()", async () => {
    const cwd = await temp();
    const tempPolicy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["/*.ts"],
      yolo: false,
      interactive: false,
    });
    expect((await tempPolicy.check("write", { path: "a.ts", content: "x" })).allow).toBe(false);

    // Even when workspace cwd === process.cwd(), /*.ts must not resolve "" -> process.cwd().
    const procPolicy = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: ["/*.ts"],
      yolo: false,
      interactive: false,
    });
    expect((await procPolicy.check("write", { path: "a.ts", content: "x" })).allow).toBe(false);
  });

  it("supports brace patterns in allowWrite through internal symlinks without widening", async () => {
    const cwd = await temp();
    const real = join(cwd, "real");
    await mkdir(real, { recursive: true });
    await symlink(real, join(cwd, "link"));
    await symlink(cwd, join(cwd, "self"));

    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["link/{a,b}.ts", "{self,other}/*.js"],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "link/a.ts", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "real/b.ts", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "real/c.ts", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "secret.js", content: "x" })).allow).toBe(false);
  });

  it("handles non-glob literal allowWrite symlinks strictly inside cwd without escaping", async () => {
    const cwd = await temp();
    const outside = await temp();
    const realDir = join(cwd, "real");
    await mkdir(realDir, { recursive: true });
    await writeFile(join(cwd, "target.txt"), "ok");
    await writeFile(join(outside, "outside.txt"), "secret");
    await symlink(join(cwd, "target.txt"), join(cwd, "link.txt"));
    await symlink(realDir, join(cwd, "dirlink"));
    await symlink(join(outside, "outside.txt"), join(cwd, "outlink.txt"));
    await symlink(cwd, join(cwd, "selflink"));

    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["link.txt", "dirlink/new.txt", "outlink.txt", "selflink"],
      yolo: false,
      interactive: false,
    });
    expect((await policy.check("write", { path: "link.txt", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "target.txt", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "dirlink/new.txt", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "real/new.txt", content: "x" })).allow).toBe(true);
    expect((await policy.check("write", { path: "real/other.txt", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "outlink.txt", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "selflink", content: "x" })).allow).toBe(false);
    expect((await policy.check("write", { path: "other.txt", content: "x" })).allow).toBe(false);
  });

  it("resolveWrite rejects workspace root itself, cwd inside .git, dangling external symlinks, and symlink loops", async () => {
    const cwd = await temp();
    const outside = await temp();
    await mkdir(join(cwd, "sub"), { recursive: true });
    await mkdir(join(cwd, ".git", "hooks"), { recursive: true });
    await symlink(cwd, join(cwd, "self"));
    await symlink(join(outside, "nonexistent.txt"), join(cwd, "dangling-out.txt"));
    await symlink(join(cwd, "loop-b"), join(cwd, "loop-a"));
    await symlink(join(cwd, "loop-a"), join(cwd, "loop-b"));

    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["**"],
      yolo: true,
      interactive: false,
    });

    await expect(policy.resolveWrite(".")).rejects.toThrow("workspace root");
    await expect(policy.resolveWrite("")).rejects.toThrow("workspace root");
    await expect(policy.resolveWrite("./")).rejects.toThrow("workspace root");
    await expect(policy.resolveWrite("sub/..")).rejects.toThrow("workspace root");
    await expect(policy.resolveWrite("self")).rejects.toThrow("workspace root");
    expect((await policy.check("write", { path: ".", content: "x" })).allow).toBe(false);
    expect((await policy.check("edit", { path: "", edits: [] })).allow).toBe(false);

    // Dangling symlink targeting outside cwd must fail containment checks.
    await expect(policy.resolveWrite("dangling-out.txt")).rejects.toThrow("outside allowed roots");
    await expect(policy.resolveRead("dangling-out.txt")).rejects.toThrow("outside allowed roots");

    // Symlink loop fails closed.
    await expect(policy.resolveWrite("loop-a")).rejects.toThrow("symbolic links");
    expect((await policy.check("write", { path: "loop-a", content: "x" })).allow).toBe(false);

    // A policy whose cwd is already inside .git must still refuse .git writes.
    const gitPolicy = new PermissionPolicy({
      cwd: join(cwd, ".git", "hooks"),
      readOnlyRoots: [],
      allowWrite: ["**"],
      yolo: true,
      interactive: false,
    });
    await expect(gitPolicy.resolveWrite("pre-commit")).rejects.toThrow("Refusing to modify .git");
  });

  it("inherit is authoritative over constructor opts", async () => {
    const cwd = await temp();
    const parent = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["src/**"],
      yolo: true,
      interactive: false,
    });
    // Conflicting explicit opts must not wipe or override the snapshot.
    const child = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: false,
      interactive: false,
      inherit: parent.snapshot(),
    });
    expect(child.yolo).toBe(true);
    expect((await child.check("write", { path: "src/a.ts", content: "x" })).allow).toBe(true);
  });
});