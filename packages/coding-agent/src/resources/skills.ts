import { chmod, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { SkillVisibility } from "../config.js";
import { findRepoRoot, isPathInside } from "./context-files.js";

export type SkillState = SkillVisibility | "model-only";
export type SkillSource = "personal" | "project" | "ancestor";

export type Skill = {
  name: string;
  description: string;
  path: string;
  disableModelInvocation: boolean;
  userInvocable: boolean;
  visibility: SkillState;
  override?: SkillVisibility;
  whenToUse?: string;
  source: SkillSource;
};

export function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  const source = text.startsWith("\ufeff") ? text.slice(1) : text;
  // The closing delimiter must be a full line, not a prefix of ---- or ---foo.
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { meta: {}, body: source };
  let meta: Record<string, unknown> = {};
  try {
    const parsed = parseYaml(match[1] ?? "");
    if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
  } catch {
    meta = {};
  }
  return { meta, body: source.slice(match[0].length) };
}

const MAX_SKILL_DEPTH = 8;

async function skillsIn(dir: string, containmentRoot?: string): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_DEPTH) return;
    let real: string;
    try {
      real = await realpath(current);
    } catch {
      return;
    }
    if (containmentRoot && !isPathInside(containmentRoot, real)) return;
    if (seen.has(real)) return;
    seen.add(real);

    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(path, depth + 1);
        continue;
      }
      // Symlinks may point at a skill directory (e.g. `~/.agents/skills/x -> ...`)
      // or at a SKILL.md file, so resolve them before deciding.
      if (entry.isSymbolicLink()) {
        try {
          const info = await stat(path);
          if (info.isDirectory()) {
            await walk(path, depth + 1);
            continue;
          }
        } catch {
          continue;
        }
      }
      if (entry.name === "SKILL.md") found.push(path);
    }
  }

  await walk(dir, 0);
  return found;
}

function firstLine(body: string): string {
  return body.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
}

export async function loadSkills(
  cwd: string,
  home: string,
  overrides: Record<string, SkillVisibility> = {},
  trustProject = false,
): Promise<{ skills: Skill[]; roots: string[] }> {
  const resolvedCwd = resolve(cwd);
  const root = await findRepoRoot(resolvedCwd);
  const realRoot = trustProject ? await realpath(root).catch(() => undefined) : undefined;
  const userHome = homedir();
  const dirs: Array<{ dir: string; source: SkillSource }> = [
    { dir: join(home, "skills"), source: "personal" },
    { dir: join(home, ".agents", "skills"), source: "personal" },
    { dir: join(userHome, ".agents", "skills"), source: "personal" },
    { dir: join(userHome, ".claude", "skills"), source: "personal" },
  ];
  // Project/ancestor skills can inject instructions and slash commands, so
  // they require the same trust decision as extensions and MCP servers.
  if (trustProject) {
    dirs.push(
      { dir: join(resolvedCwd, ".cletus", "skills"), source: "project" },
      { dir: join(resolvedCwd, ".agents", "skills"), source: "project" },
      { dir: join(resolvedCwd, ".claude", "skills"), source: "project" },
    );
    let current = resolvedCwd;
    for (;;) {
      dirs.push({ dir: join(current, ".cletus", "skills"), source: "ancestor" });
      dirs.push({ dir: join(current, ".agents", "skills"), source: "ancestor" });
      dirs.push({ dir: join(current, ".claude", "skills"), source: "ancestor" });
      if (current === root) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  const seenPaths = new Set<string>();
  const seenDirs = new Set<string>();
  const skills: Skill[] = [];
  const names = new Set<string>();
  const roots = new Set<string>();

  for (const { dir, source } of dirs) {
    let realDir = dir;
    try {
      realDir = await realpath(dir);
    } catch {
      continue;
    }
    if (source !== "personal") {
      if (!realRoot || !isPathInside(realRoot, realDir)) continue;
    }
    if (seenDirs.has(realDir)) continue;
    seenDirs.add(realDir);
    const containmentRoot = source === "personal" ? undefined : realDir;
    for (const file of await skillsIn(dir, containmentRoot)) {
      let real = file;
      try {
        real = await realpath(file);
      } catch {
        continue;
      }
      if (
        containmentRoot &&
        (!isPathInside(containmentRoot, real) || !realRoot || !isPathInside(realRoot, real))
      ) {
        continue;
      }
      if (seenPaths.has(real)) continue;
      seenPaths.add(real);
      let text: string;
      try {
        text = await readFile(real, "utf8");
      } catch {
        continue;
      }
      const { meta, body } = parseFrontmatter(text);
      const name =
        typeof meta["name"] === "string" && meta["name"].trim()
          ? meta["name"].trim()
          : basename(dirname(real));
      const description =
        typeof meta["description"] === "string" && meta["description"].trim()
          ? meta["description"].trim()
          : firstLine(body);
      if (!name || !description) continue;
      if (names.has(name)) continue;
      names.add(name);
      if (basename(real) === "SKILL.md") {
        roots.add(dirname(real));
      }

      const override = overrides[name];
      const frontmatterDisable = meta["disable-model-invocation"] === true;
      const frontmatterUser = meta["user-invocable"] !== false;
      const modelVisible = override
        ? override === "on" || override === "name-only"
        : !frontmatterDisable;
      const userInvocable = override
        ? override !== "off"
        : frontmatterUser;
      const visibility: SkillState =
        override ??
        (!modelVisible
          ? userInvocable
            ? "user-invocable-only"
            : "off"
          : userInvocable
            ? "on"
            : "model-only");
      const skill: Skill = {
        name,
        description,
        path: real,
        disableModelInvocation: !modelVisible,
        userInvocable,
        visibility,
        source,
      };
      if (override) skill.override = override;
      if (typeof meta["when_to_use"] === "string") {
        skill.whenToUse = meta["when_to_use"];
      }
      skills.push(skill);
    }
  }
  return { skills, roots: [...roots] };
}

export async function setSkillModelInvocation(
  path: string,
  disabled: boolean,
): Promise<void> {
  const text = await readFile(path, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) throw new Error(`Skill has no frontmatter: ${path}`);
  let meta: Record<string, unknown> = {};
  try {
    const parsed = parseYaml(match[1] ?? "");
    if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
  } catch {
    throw new Error(`Invalid skill frontmatter: ${path}`);
  }
  if (disabled) meta["disable-model-invocation"] = true;
  else delete meta["disable-model-invocation"];
  const header = stringifyYaml(meta).trimEnd();
  const body = text.slice(match[0].length);
  const updated = `---\n${header}\n---\n${body}`;
  const info = await stat(path);
  const temp = join(dirname(path), `.${Date.now()}.${process.pid}.skill.tmp`);
  await writeFile(temp, updated, "utf8");
  await chmod(temp, info.mode);
  await rename(temp, path);
}
