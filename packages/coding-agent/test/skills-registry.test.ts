import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installRegistrySkill,
  searchSkillRegistry,
  type RegistrySkill,
} from "../src/resources/skills-registry.js";

const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(body, { status, ...(headers ? { headers } : {}) });
}

function makeSkill(overrides: Partial<RegistrySkill> = {}): RegistrySkill {
  return {
    id: "acme/skills/pdf",
    source: "acme/skills",
    skillId: "pdf",
    name: "pdf",
    installs: 10,
    ...overrides,
  };
}

describe("skills-registry", () => {
  const dirs: string[] = [];
  let originalHome: string | undefined;
  let fakeHome: string;

  beforeEach(async () => {
    originalHome = process.env["HOME"];
    fakeHome = await mkdtemp(join(tmpdir(), "cletus-reg-"));
    dirs.push(fakeHome);
    process.env["HOME"] = fakeHome;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (originalHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = originalHome;
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe("searchSkillRegistry", () => {
    it("filters out entries with unsafe skillId or source values", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            skills: [
              { id: "ok", source: "acme/skills", skillId: "pdf", name: "PDF", installs: 5 },
              { id: "bad1", source: "acme/skills", skillId: "..", name: "Bad1", installs: 1 },
              { id: "bad2", source: "acme/skills", skillId: ".hidden", name: "Bad2", installs: 1 },
              { id: "bad3", source: "../..", skillId: "pdf", name: "Bad3", installs: 1 },
              { id: "bad4", source: "acme/..", skillId: "pdf", name: "Bad4", installs: 1 },
              { id: "bad5", source: "acme/skills", skillId: "a/b", name: "Bad5", installs: 1 },
            ],
          }),
        ),
      );
      const results = await searchSkillRegistry("pdf");
      expect(results).toHaveLength(1);
      expect(results[0]?.skillId).toBe("pdf");
    });
  });

  describe("installRegistrySkill", () => {
    it.each([".", "..", ".hidden", "../evil", "a/b", "a\\b", "foo..bar", ""])(
      "rejects invalid skillId %j before making network requests",
      async (skillId) => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        await expect(installRegistrySkill(makeSkill({ skillId }))).rejects.toThrow(/Invalid skill id/i);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      "../..",
      "acme/..",
      "acme/.",
      "./repo",
      "../repo",
      ".acme/repo",
      "-acme/repo",
      "acme-/repo",
      "a--b/repo",
      "acme/repo/extra",
      "noslash",
    ])("rejects invalid source %j before making network requests", async (source) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(installRegistrySkill(makeSkill({ source }))).rejects.toThrow(/Invalid repository/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("resolves commits/HEAD first, fetches git/trees/<sha>, and installs cleanly", async () => {
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          urls.push(url);
          if (url === "https://api.github.com/repos/acme/skills/commits/HEAD") {
            return jsonResponse({ sha: COMMIT_SHA });
          }
          if (url === `https://api.github.com/repos/acme/skills/git/trees/${COMMIT_SHA}?recursive=1`) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "skills/pdf/SKILL.md", type: "blob", size: 40 },
                { path: "skills/pdf/scripts/run.sh", type: "blob", size: 12 },
                { path: "skills/other/SKILL.md", type: "blob", size: 20 },
              ],
            });
          }
          if (url === `https://raw.githubusercontent.com/acme/skills/${COMMIT_SHA}/skills/pdf/SKILL.md`) {
            return textResponse("---\nname: pdf\ndescription: PDF tool\n---\nBody\n");
          }
          if (url === `https://raw.githubusercontent.com/acme/skills/${COMMIT_SHA}/skills/pdf/scripts/run.sh`) {
            return textResponse("#!/bin/sh\n");
          }
          return textResponse("not found", 404);
        }),
      );

      const dir = await installRegistrySkill(makeSkill());
      expect(urls[0]).toBe("https://api.github.com/repos/acme/skills/commits/HEAD");
      expect(urls[1]).toBe(
        `https://api.github.com/repos/acme/skills/git/trees/${COMMIT_SHA}?recursive=1`,
      );
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toContain("PDF tool");
      expect(await readFile(join(dir, "scripts", "run.sh"), "utf8")).toBe("#!/bin/sh\n");
      const entries = await readdir(join(fakeHome, ".claude", "skills"));
      expect(entries).toEqual(["pdf"]);
    });

    it("rejects truncated git trees", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: true,
              tree: [{ path: "skills/pdf/SKILL.md", type: "blob" }],
            });
          }
          return textResponse("unexpected", 500);
        }),
      );

      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/truncated/i);
    });

    it("does not silently fall back to an unrelated shortest-path SKILL.md", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [{ path: "skills/unrelated/SKILL.md", type: "blob" }],
            });
          }
          return textResponse("unexpected", 500);
        }),
      );

      await expect(installRegistrySkill(makeSkill({ skillId: "pdf" }))).rejects.toThrow(
        /SKILL\.md not found/i,
      );
    });

    it("installs a single root SKILL.md repository", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "SKILL.md", type: "blob" },
                { path: "helper.txt", type: "blob" },
              ],
            });
          }
          if (url.endsWith(`/${COMMIT_SHA}/SKILL.md`)) {
            return textResponse("---\nname: root-skill\ndescription: Root\n---\n");
          }
          if (url.endsWith(`/${COMMIT_SHA}/helper.txt`)) {
            return textResponse("helper content");
          }
          return textResponse("not found", 404);
        }),
      );

      const dir = await installRegistrySkill(makeSkill({ skillId: "root-skill" }));
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toContain("Root");
      expect(await readFile(join(dir, "helper.txt"), "utf8")).toBe("helper content");
    });

    it("does not fall back to root SKILL.md when multiple SKILL.md files exist and none match", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "SKILL.md", type: "blob" },
                { path: "skills/other/SKILL.md", type: "blob" },
              ],
            });
          }
          return textResponse("unexpected", 500);
        }),
      );

      await expect(installRegistrySkill(makeSkill({ skillId: "missing" }))).rejects.toThrow(
        /SKILL\.md not found/i,
      );
    });

    it("rejects relative path traversal entries and cleans up staging dir", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "skills/pdf/SKILL.md", type: "blob" },
                { path: "skills/pdf/sub/../../pwned.txt", type: "blob" },
              ],
            });
          }
          if (url.endsWith("/SKILL.md")) return textResponse("ok");
          return textResponse("evil");
        }),
      );

      await expect(installRegistrySkill(makeSkill())).rejects.toThrow();
      const skillsRoot = join(fakeHome, ".claude", "skills");
      const entries = await readdir(skillsRoot).catch(() => []);
      expect(entries).toEqual([]);
    });

    it("URL-encodes every segment of entry.path in raw GitHub URLs", async () => {
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "skills/pdf/SKILL.md", type: "blob" },
                { path: "skills/pdf/docs/guide #1?v=2%.md", type: "blob" },
              ],
            });
          }
          if (
            url === `https://raw.githubusercontent.com/acme/skills/${COMMIT_SHA}/skills/pdf/SKILL.md`
          ) {
            return textResponse("---\nname: pdf\ndescription: PDF\n---\n");
          }
          if (
            url ===
            `https://raw.githubusercontent.com/acme/skills/${COMMIT_SHA}/skills/pdf/docs/guide%20%231%3Fv%3D2%25.md`
          ) {
            return textResponse("encoded ok");
          }
          return textResponse("not found", 404);
        }),
      );

      const dir = await installRegistrySkill(makeSkill());
      expect(requestedUrls).toContain(
        `https://raw.githubusercontent.com/acme/skills/${COMMIT_SHA}/skills/pdf/docs/guide%20%231%3Fv%3D2%25.md`,
      );
      expect(await readFile(join(dir, "docs", "guide #1?v=2%.md"), "utf8")).toBe("encoded ok");
    });

    it("enforces file count cap and byte size cap", async () => {
      const tooManyFiles = Array.from({ length: 300 }, (_, i) => ({
        path: i === 0 ? "skills/pdf/SKILL.md" : `skills/pdf/file-${i}.txt`,
        type: "blob",
      }));
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({ truncated: false, tree: tooManyFiles });
          }
          return textResponse("ok");
        }),
      );
      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/file/i);

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "skills/pdf/SKILL.md", type: "blob" },
                { path: "skills/pdf/huge.bin", type: "blob", size: 100 * 1024 * 1024 },
              ],
            });
          }
          if (url.endsWith("/SKILL.md")) return textResponse("ok");
          return textResponse("x".repeat(6 * 1024 * 1024));
        }),
      );
      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/size|large|bytes/i);
    });

    it("cleans up staging dir on download failure and preserves existing install", async () => {
      const existingDir = join(fakeHome, ".claude", "skills", "pdf");
      await mkdir(existingDir, { recursive: true });
      await writeFile(join(existingDir, "SKILL.md"), "previous version", "utf8");

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [
                { path: "skills/pdf/SKILL.md", type: "blob" },
                { path: "skills/pdf/fail.txt", type: "blob" },
              ],
            });
          }
          if (url.endsWith("/SKILL.md")) return textResponse("new version");
          return textResponse("boom", 500);
        }),
      );

      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/Failed to download/i);
      expect(await readFile(join(existingDir, "SKILL.md"), "utf8")).toBe("previous version");
      const entries = await readdir(join(fakeHome, ".claude", "skills"));
      expect(entries).toEqual(["pdf"]);
    });

    it("rejects traversal in chosen prefix, backslash paths, git symlinks, and invalid commit SHAs", async () => {
      // Invalid commit SHA
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ sha: "not-a-sha" })),
      );
      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/Invalid commit SHA/i);

      // Traversal in chosen prefix
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          return jsonResponse({
            truncated: false,
            tree: [{ path: "../evil/pdf/SKILL.md", type: "blob" }],
          });
        }),
      );
      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/Unsafe path/i);

      // Backslash traversal in relative path
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          return jsonResponse({
            truncated: false,
            tree: [
              { path: "skills/pdf/SKILL.md", type: "blob" },
              { path: "skills/pdf/a\\..\\escape.txt", type: "blob" },
            ],
          });
        }),
      );
      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/Unsafe path/i);

      // Git symlink entry (mode 120000)
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          return jsonResponse({
            truncated: false,
            tree: [
              { path: "skills/pdf/SKILL.md", type: "blob" },
              { path: "skills/pdf/link", type: "blob", mode: "120000" },
            ],
          });
        }),
      );
      await expect(installRegistrySkill(makeSkill())).rejects.toThrow(/symlink/i);
    });

    it("atomically replaces an existing symlinked skill destination without touching its target", async () => {
      const outside = await mkdtemp(join(tmpdir(), "cletus-reg-out-"));
      dirs.push(outside);
      await writeFile(join(outside, "keep.txt"), "untouched", "utf8");

      const skillsRoot = join(fakeHome, ".claude", "skills");
      await mkdir(skillsRoot, { recursive: true });
      await symlink(outside, join(skillsRoot, "pdf"));

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/commits/HEAD")) return jsonResponse({ sha: COMMIT_SHA });
          if (url.includes("/git/trees/")) {
            return jsonResponse({
              truncated: false,
              tree: [{ path: "skills/pdf/SKILL.md", type: "blob" }],
            });
          }
          return textResponse("---\nname: pdf\ndescription: Clean\n---\n");
        }),
      );

      const dir = await installRegistrySkill(makeSkill());
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toContain("Clean");
      expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("untouched");
      expect(await readdir(outside)).toEqual(["keep.txt"]);
    });
  });
});
