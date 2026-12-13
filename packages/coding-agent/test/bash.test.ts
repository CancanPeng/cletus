import { access, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolContentText } from "@cletus/ai";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { isStrictlyInside, realResolve } from "../src/permissions/sandbox.js";
import { createBashTool } from "../src/tools/bash.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("bash tool", () => {
  it("streams partial output before completion", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-bash-"));
    dirs.push(cwd);
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createBashTool({
      policy,
      cwd,
      home: cwd,
      model: "fake",
      sessionId: "test",
    });
    const updates: string[] = [];
    const result = await tool.execute(
      { command: "printf one; sleep 0.25; printf two" },
      {
        cwd,
        toolCallId: "call",
        signal: new AbortController().signal,
        onUpdate: (partial) => {
          updates.push(toolContentText(partial.content));
        },
      },
    );
    expect(updates.some((text) => text.includes("one"))).toBe(true);
    expect(toolContentText(result.content)).toContain("onetwo");
  });

  it("preserves multibyte characters split across output chunks", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-bash-"));
    dirs.push(cwd);
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createBashTool({ policy, cwd, home: cwd, model: "fake", sessionId: "test" });
    const result = await tool.execute(
      { command: "printf '\\344\\275'; sleep 0.05; printf '\\240\\345\\245\\275'" },
      {
        cwd,
        toolCallId: "call-utf8",
        signal: new AbortController().signal,
        onUpdate: () => {},
      },
    );
    expect(toolContentText(result.content)).toContain("你好");
  });

  it("writes the full output log before returning a truncated result", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-bash-"));
    dirs.push(cwd);
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createBashTool({ policy, cwd, home: cwd, model: "fake", sessionId: "test" });
    const result = await tool.execute(
      { command: "for i in $(seq 1 3000); do echo \"line $i\"; done" },
      {
        cwd,
        toolCallId: "call-log",
        signal: new AbortController().signal,
        onUpdate: () => {},
      },
    );
    const text = toolContentText(result.content) ?? "";
    expect(text).toContain("truncated");
    const logPath = join(cwd, "tmp", "bash-call-log.log");
    const log = await readFile(logPath, "utf8");
    expect(log).toContain("line 1\n");
    expect(log).toContain("line 3000");
  });

  it("sanitizes malicious toolCallId values so truncated logs never escape home/tmp", async () => {
    const parent = await mkdtemp(join(tmpdir(), "cletus-bash-escape-"));
    dirs.push(parent);
    const home = join(parent, "home");
    const cwd = join(parent, "work");
    await mkdir(home, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createBashTool({ policy, cwd, home, model: "fake", sessionId: "test" });

    for (const maliciousId of ["x/../../escape", "../../..", "a\\..\\..\\escape"]) {
      const result = await tool.execute(
        { command: "for i in $(seq 1 3000); do echo \"line $i\"; done" },
        {
          cwd,
          toolCallId: maliciousId,
          signal: new AbortController().signal,
          onUpdate: () => {},
        },
      );
      const text = toolContentText(result.content) ?? "";
      expect(text).toContain("Full output:");
      const match = text.match(/Full output: (.+)/);
      expect(match?.[1]).toBeTruthy();
      const writtenPath = match![1]!.trim();
      const realTmp = await realResolve(join(home, "tmp"));
      const realWritten = await realResolve(writtenPath);
      expect(isStrictlyInside(realTmp, realWritten)).toBe(true);
      const log = await readFile(realWritten, "utf8");
      expect(log).toContain("line 1\n");
      expect(log).toContain("line 3000");
    }

    await expect(access(join(home, "escape.log"))).rejects.toThrow();
    await expect(access(join(parent, "escape.log"))).rejects.toThrow();
  });

  it("refuses writing truncated log through a symlink escaping home/tmp", async () => {
    const parent = await mkdtemp(join(tmpdir(), "cletus-bash-symlink-"));
    dirs.push(parent);
    const home = join(parent, "home");
    const cwd = join(parent, "work");
    const victim = join(parent, "victim.log");
    await mkdir(join(home, "tmp"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await symlink(victim, join(home, "tmp", "bash-symlinked.log"));

    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createBashTool({ policy, cwd, home, model: "fake", sessionId: "test" });
    const result = await tool.execute(
      { command: "for i in $(seq 1 3000); do echo \"line $i\"; done" },
      {
        cwd,
        toolCallId: "symlinked",
        signal: new AbortController().signal,
        onUpdate: () => {},
      },
    );
    const text = toolContentText(result.content) ?? "";
    expect(text).not.toContain("Full output:");
    await expect(access(victim)).rejects.toThrow();
  });
});

describe("bash tool environment", () => {
  it("exports the model ref so nested cletus runs can resolve it", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cletus-bash-env-"));
    dirs.push(cwd);
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createBashTool({
      policy,
      cwd,
      home: cwd,
      model: "aliyun-token-plan/deepseek-v4.1-flash-1017",
      sessionId: "test",
    });
    const result = await tool.execute(
      { command: "printf %s \"$CLETUS_MODEL\"" },
      { cwd, toolCallId: "call-env", signal: new AbortController().signal, onUpdate: () => {} },
    );
    expect(toolContentText(result.content)).toContain("aliyun-token-plan/deepseek-v4.1-flash-1017");
  });
});
