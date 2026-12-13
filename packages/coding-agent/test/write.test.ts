import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolContentText } from "@cletus/ai";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { createWriteTool } from "../src/tools/write.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-write-"));
  dirs.push(dir);
  return dir;
}

function context(cwd: string) {
  return {
    cwd,
    toolCallId: "w1",
    signal: new AbortController().signal,
    onUpdate: () => undefined,
  };
}

describe("write tool", () => {
  it("writes files atomically and creates missing parent directories without leaking temp files", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createWriteTool({ policy });
    const result = await tool.execute(
      { path: "nested/dir/hello.txt", content: "hello world" },
      context(cwd),
    );
    expect(result.isError).toBeFalsy();
    expect(toolContentText(result.content)).toContain("11 bytes");
    expect(await readFile(join(cwd, "nested/dir/hello.txt"), "utf8")).toBe("hello world");
    const entries = await readdir(join(cwd, "nested/dir"));
    expect(entries.filter((e) => e.endsWith(".cletus.tmp"))).toEqual([]);
  });

  it("refuses writing to workspace root and never writes temp files into parent directory", async () => {
    const parent = await temp();
    const cwd = join(parent, "workspace");
    await mkdir(cwd, { recursive: true });
    await symlink(cwd, join(cwd, "self"));
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["**"],
      yolo: true,
      interactive: false,
    });
    const tool = createWriteTool({ policy });

    for (const badPath of [".", "", "./", "self"]) {
      await expect(
        tool.execute({ path: badPath, content: "leak" }, context(cwd)),
      ).rejects.toThrow("workspace root");
    }

    const parentEntries = await readdir(parent);
    expect(parentEntries).toEqual(["workspace"]);
  });

  it("cleans up temp files when rename fails", async () => {
    const cwd = await temp();
    await mkdir(join(cwd, "existing-dir"), { recursive: true });
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createWriteTool({ policy });

    // Renaming a regular file over an existing directory fails with EISDIR.
    await expect(
      tool.execute({ path: "existing-dir", content: "boom" }, context(cwd)),
    ).rejects.toThrow();

    const entries = await readdir(cwd);
    expect(entries.filter((e) => e.endsWith(".cletus.tmp"))).toEqual([]);
  });
});
