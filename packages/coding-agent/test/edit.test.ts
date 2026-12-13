import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolContentText } from "@cletus/ai";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { createEditTool } from "../src/tools/edit.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-edit-"));
  dirs.push(dir);
  return dir;
}

function context(cwd: string) {
  return {
    cwd,
    toolCallId: "t1",
    signal: new AbortController().signal,
    onUpdate: () => undefined,
  };
}

describe("edit tool", () => {
  it("applies multiple edits atomically and preserves CRLF", async () => {
    const cwd = await temp();
    const path = join(cwd, "file.txt");
    await writeFile(path, "a\r\nb\r\nc\r\n", "utf8");
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    const result = await tool.execute(
      {
        path: "file.txt",
        edits: [
          { oldText: "a\nb", newText: "x\ny" },
          { oldText: "c", newText: "z" },
        ],
      },
      context(cwd),
    );
    expect(result.isError, toolContentText(result.content)).toBeFalsy();
    expect(await readFile(path, "utf8")).toBe("x\r\ny\r\nz\r\n");
  });

  it("rejects duplicate and missing matches", async () => {
    const cwd = await temp();
    await writeFile(join(cwd, "file.txt"), "same same\n", "utf8");
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    const duplicate = await tool.execute(
      { path: "file.txt", edits: [{ oldText: "same", newText: "other" }] },
      context(cwd),
    );
    expect(duplicate.isError).toBe(true);
    expect(toolContentText(duplicate.content)).toContain("matched 2 times");
    const missing = await tool.execute(
      { path: "file.txt", edits: [{ oldText: "absent", newText: "other" }] },
      context(cwd),
    );
    expect(missing.isError).toBe(true);
    expect(toolContentText(missing.content)).toContain("not found");
  });

  it("rejects editing workspace root itself", async () => {
    const cwd = await temp();
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: ["**"],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    await expect(
      tool.execute({ path: ".", edits: [{ oldText: "a", newText: "b" }] }, context(cwd)),
    ).rejects.toThrow("workspace root");
  });

  it("cleans up temp files if chmod or rename fails during atomic replace", async () => {
    const cwd = await temp();
    const filePath = join(cwd, "file.txt");
    await writeFile(filePath, "hello\n", "utf8");
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });

    let sawTempOnDisk = false;
    vi.resetModules();
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...actual,
        rename: async (oldPath: Parameters<typeof actual.rename>[0], _newPath: Parameters<typeof actual.rename>[1]) => {
          const entries = await actual.readdir(cwd);
          sawTempOnDisk = entries.some((entry) => String(oldPath).endsWith(entry) && entry.endsWith(".cletus.tmp"));
          throw new Error("simulated rename failure");
        },
      };
    });
    try {
      const { createEditTool: createMockedEditTool } = await import("../src/tools/edit.js");
      const tool = createMockedEditTool({ policy });
      await expect(
        tool.execute(
          { path: "file.txt", edits: [{ oldText: "hello", newText: "world" }] },
          context(cwd),
        ),
      ).rejects.toThrow("simulated rename failure");
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }

    expect(sawTempOnDisk).toBe(true);
    const entries = await readdir(cwd);
    expect(entries.filter((e) => e.endsWith(".cletus.tmp"))).toEqual([]);
    expect(await readFile(filePath, "utf8")).toBe("hello\n");
  });

  it("does not double CR (\\r\\r\\n) when LF oldText is replaced with CRLF newText in a CRLF file", async () => {
    const cwd = await temp();
    const path = join(cwd, "crlf.txt");
    await writeFile(path, "a\r\nb\r\nc\r\n", "utf8");
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    const result = await tool.execute(
      {
        path: "crlf.txt",
        edits: [{ oldText: "a\nb", newText: "x\r\ny" }],
      },
      context(cwd),
    );
    expect(result.isError, toolContentText(result.content)).toBeFalsy();
    const updated = await readFile(path, "utf8");
    expect(updated).toBe("x\r\ny\r\nc\r\n");
    expect(updated).not.toContain("\r\r\n");
  });

  it("rejects non-UTF-8 binary files without corrupting them", async () => {
    const cwd = await temp();
    const path = join(cwd, "invalid-utf8.bin");
    const originalBytes = Buffer.from([0x80, 0x81, 0xff, 0xfe, 0x61, 0x62]);
    await writeFile(path, originalBytes);
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    const result = await tool.execute(
      { path: "invalid-utf8.bin", edits: [{ oldText: "ab", newText: "cd" }] },
      context(cwd),
    );
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toMatch(/UTF-8|binary/i);
    expect((await readFile(path)).equals(originalBytes)).toBe(true);
  });

  it("rejects files exceeding the 10MB edit size cap", async () => {
    const cwd = await temp();
    const path = join(cwd, "huge.txt");
    await writeFile(path, Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    const result = await tool.execute(
      { path: "huge.txt", edits: [{ oldText: "aaa", newText: "bbb" }] },
      context(cwd),
    );
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toContain("10MB");
  });

  it("preserves UTF-8 BOM without triggering false concurrent change errors", async () => {
    const cwd = await temp();
    const path = join(cwd, "bom.txt");
    await writeFile(path, "\uFEFFhello\nworld\n", "utf8");
    const policy = new PermissionPolicy({
      cwd,
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const tool = createEditTool({ policy });
    const result = await tool.execute(
      { path: "bom.txt", edits: [{ oldText: "world", newText: "cletus" }] },
      context(cwd),
    );
    expect(result.isError, toolContentText(result.content)).toBeFalsy();
    expect(await readFile(path, "utf8")).toBe("\uFEFFhello\ncletus\n");
  });
});