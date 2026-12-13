import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolContentText } from "@cletus/ai";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { createFindTool } from "../src/tools/find.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-find-"));
  dirs.push(dir);
  return dir;
}

function makePolicy(cwd: string, readOnlyRoots: string[] = []): PermissionPolicy {
  return new PermissionPolicy({
    cwd,
    readOnlyRoots,
    allowWrite: [],
    yolo: false,
    interactive: false,
  });
}

function context(cwd: string, signal = new AbortController().signal) {
  return {
    cwd,
    toolCallId: "f1",
    signal,
    onUpdate: () => undefined,
  };
}

describe("find tool", () => {
  it("matches normal glob patterns, honors path/limit, and excludes node_modules/.git/dist", async () => {
    const cwd = await temp();
    await mkdir(join(cwd, "src/sub"), { recursive: true });
    await mkdir(join(cwd, "node_modules/pkg"), { recursive: true });
    await mkdir(join(cwd, ".git/objects"), { recursive: true });
    await mkdir(join(cwd, "dist"), { recursive: true });
    await writeFile(join(cwd, "root.ts"), "1");
    await writeFile(join(cwd, "src/a.ts"), "1");
    await writeFile(join(cwd, "src/b.ts"), "1");
    await writeFile(join(cwd, "src/sub/c.js"), "1");
    await writeFile(join(cwd, "node_modules/pkg/dep.ts"), "1");
    await writeFile(join(cwd, ".git/config"), "1");
    await writeFile(join(cwd, "dist/out.ts"), "1");

    const tool = createFindTool({ policy: makePolicy(cwd), cwd });

    const allTs = await tool.execute({ pattern: "**/*.ts" }, context(cwd));
    expect(allTs.isError).toBeFalsy();
    expect(toolContentText(allTs.content).split("\n")).toEqual([
      "root.ts",
      "src/a.ts",
      "src/b.ts",
    ]);

    const shallowTs = await tool.execute({ pattern: "*.ts" }, context(cwd));
    expect(toolContentText(shallowTs.content)).toBe("root.ts");

    const braced = await tool.execute({ pattern: "src/{a.ts,sub/c.js}" }, context(cwd));
    expect(toolContentText(braced.content).split("\n")).toEqual(["src/a.ts", "src/sub/c.js"]);

    const leadingDot = await tool.execute({ pattern: "./src/*.ts" }, context(cwd));
    expect(toolContentText(leadingDot.content).split("\n")).toEqual(["src/a.ts", "src/b.ts"]);

    const subPath = await tool.execute({ pattern: "**/*", path: "src" }, context(cwd));
    expect(toolContentText(subPath.content).split("\n")).toEqual(["a.ts", "b.ts", "sub/c.js"]);

    const limited = await tool.execute({ pattern: "**/*.ts", limit: 2 }, context(cwd));
    expect(toolContentText(limited.content).split("\n")).toEqual(["root.ts", "src/a.ts"]);

    const empty = await tool.execute({ pattern: "**/*.rs" }, context(cwd));
    expect(toolContentText(empty.content)).toBe("No files found");
  });

  it("rejects absolute and parent-traversal glob patterns", async () => {
    const cwd = await temp();
    const tool = createFindTool({ policy: makePolicy(cwd), cwd });
    for (const bad of ["/etc/*", "../**", "src/../secret.txt", ""]) {
      const res = await tool.execute({ pattern: bad }, context(cwd));
      expect(res.isError).toBe(true);
    }
  });

  it("never traverses or discloses symlinks pointing outside allowed read roots", async () => {
    const cwd = await temp();
    const outside = await temp();
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(outside, "nested"), { recursive: true });
    await writeFile(join(cwd, "src/inside.ts"), "ok");
    await writeFile(join(outside, "secret.txt"), "top secret");
    await writeFile(join(outside, "nested/deep.ts"), "top secret");

    // Directory symlink, nested directory symlink, chained symlink, and file symlink pointing outside.
    await symlink(outside, join(cwd, "extlink"));
    await symlink(outside, join(cwd, "src/nested-extlink"));
    await symlink(join(cwd, "extlink"), join(cwd, "chainlink"));
    await symlink(join(outside, "secret.txt"), join(cwd, "leak.txt"));
    await symlink(join(outside, "missing.txt"), join(cwd, "dangling-out.txt"));

    const tool = createFindTool({ policy: makePolicy(cwd), cwd });

    const all = await tool.execute({ pattern: "**/*" }, context(cwd));
    expect(all.isError).toBeFalsy();
    const text = toolContentText(all.content);
    expect(text).toBe("src/inside.ts");
    expect(text).not.toContain("secret.txt");
    expect(text).not.toContain("deep.ts");
    expect(text).not.toContain("extlink");
    expect(text).not.toContain("leak.txt");
    expect(text).not.toContain("dangling-out.txt");

    const explicitExt = await tool.execute({ pattern: "extlink/**" }, context(cwd));
    expect(toolContentText(explicitExt.content)).toBe("No files found");

    const explicitFile = await tool.execute({ pattern: "extlink/secret.txt" }, context(cwd));
    expect(toolContentText(explicitFile.content)).toBe("No files found");

    const explicitChain = await tool.execute({ pattern: "chainlink/**" }, context(cwd));
    expect(toolContentText(explicitChain.content)).toBe("No files found");

    const explicitLeak = await tool.execute({ pattern: "leak.txt" }, context(cwd));
    expect(toolContentText(explicitLeak.content)).toBe("No files found");

    await expect(
      tool.execute({ pattern: "**/*", path: "extlink" }, context(cwd)),
    ).rejects.toThrow("outside allowed roots");
  });

  it("allows internal symlinks and allowed readOnlyRoots while preventing symlink cycles", async () => {
    const cwd = await temp();
    const roRoot = await temp();
    await mkdir(join(cwd, "real"), { recursive: true });
    await writeFile(join(cwd, "real/file.ts"), "ok");
    await writeFile(join(roRoot, "skill.md"), "doc");

    await symlink(join(cwd, "real"), join(cwd, "alias"));
    await symlink(roRoot, join(cwd, "skills"));
    await symlink(cwd, join(cwd, "loop"));
    await symlink(join(cwd, "nonexistent"), join(cwd, "dangling"));

    const tool = createFindTool({ policy: makePolicy(cwd, [roRoot]), cwd });
    const result = await tool.execute({ pattern: "**/*" }, context(cwd));
    expect(result.isError).toBeFalsy();
    expect(toolContentText(result.content).split("\n")).toEqual([
      "alias/file.ts",
      "real/file.ts",
      "skills/skill.md",
    ]);
  });

  it("respects ctx.signal.aborted", async () => {
    const cwd = await temp();
    await writeFile(join(cwd, "a.ts"), "ok");
    const controller = new AbortController();
    controller.abort();

    const tool = createFindTool({ policy: makePolicy(cwd), cwd });
    const result = await tool.execute({ pattern: "**/*.ts" }, context(cwd, controller.signal));
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toContain("aborted");
  });
});
