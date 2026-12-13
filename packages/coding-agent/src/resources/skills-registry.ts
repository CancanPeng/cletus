import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";

export type RegistrySkill = {
  id: string;
  source: string;
  skillId: string;
  name: string;
  installs: number;
};

const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

const MAX_SKILL_FILES = 200;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

function isValidSkillId(skillId: string): boolean {
  return SKILL_ID_RE.test(skillId);
}

function parseRepoSource(source: string): { owner: string; repo: string } | undefined {
  const parts = source.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts;
  if (!owner || !repo) return undefined;
  if (!GITHUB_OWNER_RE.test(owner) || owner.includes("--")) return undefined;
  if (!GITHUB_REPO_RE.test(repo) || repo === "." || repo === "..") return undefined;
  return { owner, repo };
}

function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function isStrictlyInside(parent: string, child: string): boolean {
  return child !== parent && isInside(parent, child);
}

function validateRelativeSegments(relativePath: string, fullPath: string): string[] {
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    isAbsolute(relativePath)
  ) {
    throw new Error(`Unsafe path in skill archive: ${fullPath}`);
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Unsafe path in skill archive: ${fullPath}`);
  }
  return segments;
}

async function readResponseWithLimit(
  response: Response,
  maxFileBytes: number,
  remainingTotalBytes: number,
  entryPath: string,
): Promise<Buffer> {
  const limit = Math.min(maxFileBytes, remainingTotalBytes);
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > limit) {
      throw new Error(`File ${entryPath} exceeds maximum allowed size (${limit} bytes)`);
    }
  }
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`File ${entryPath} exceeds maximum allowed size (${limit} bytes)`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, size);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (data.byteLength > limit) {
    throw new Error(`File ${entryPath} exceeds maximum allowed size (${limit} bytes)`);
  }
  return data;
}

async function json(url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "cletus",
    },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`GitHub returned ${response.status} for ${url}`);
  return (await response.json()) as Record<string, unknown>;
}

export async function searchSkillRegistry(
  query: string,
  signal?: AbortSignal,
): Promise<RegistrySkill[]> {
  const response = await fetch(
    `https://skills.sh/api/search?q=${encodeURIComponent(query)}`,
    {
      headers: { accept: "application/json" },
      ...(signal ? { signal } : {}),
    },
  );
  if (!response.ok) {
    throw new Error(`skills.sh returned ${response.status}`);
  }
  const body = (await response.json()) as Record<string, unknown>;
  const skills = Array.isArray(body["skills"]) ? body["skills"] : [];
  const results: RegistrySkill[] = [];
  for (const raw of skills) {
    if (!raw || typeof raw !== "object") continue;
    if (
      !("source" in raw) ||
      typeof raw.source !== "string" ||
      !("skillId" in raw) ||
      typeof raw.skillId !== "string"
    ) {
      continue;
    }
    if (!isValidSkillId(raw.skillId) || !parseRepoSource(raw.source)) {
      continue;
    }
    results.push({
      id: "id" in raw && typeof raw.id === "string" ? raw.id : `${raw.source}/${raw.skillId}`,
      source: raw.source,
      skillId: raw.skillId,
      name: "name" in raw && typeof raw.name === "string" ? raw.name : raw.skillId,
      installs: "installs" in raw && typeof raw.installs === "number" ? raw.installs : 0,
    });
  }
  return results;
}

type TreeEntry = { path: string; type: string; mode?: string; size?: number };

export async function installRegistrySkill(
  skill: RegistrySkill,
  signal?: AbortSignal,
): Promise<string> {
  if (!isValidSkillId(skill.skillId)) {
    throw new Error(`Invalid skill id: ${skill.skillId}`);
  }
  const parsedSource = parseRepoSource(skill.source);
  if (!parsedSource) {
    throw new Error(`Invalid repository: ${skill.source}`);
  }
  const { owner, repo } = parsedSource;
  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);

  // Resolve HEAD to an immutable commit SHA first so tree discovery and raw
  // file downloads target the exact same commit.
  const commit = await json(
    `https://api.github.com/repos/${encodedOwner}/${encodedRepo}/commits/HEAD`,
    signal,
  );
  const sha = typeof commit["sha"] === "string" ? commit["sha"] : "";
  if (!COMMIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid commit SHA returned for ${skill.source}`);
  }

  const tree = await json(
    `https://api.github.com/repos/${encodedOwner}/${encodedRepo}/git/trees/${encodeURIComponent(sha)}?recursive=1`,
    signal,
  );
  if (tree["truncated"] === true) {
    throw new Error(`Repository tree for ${skill.source} is truncated`);
  }

  const entries = Array.isArray(tree["tree"]) ? tree["tree"] : [];
  const files = entries.filter(
    (entry): entry is TreeEntry =>
      Boolean(entry) &&
      typeof entry === "object" &&
      "path" in entry &&
      typeof entry.path === "string" &&
      "type" in entry &&
      entry.type === "blob",
  );
  const candidates = files.filter(
    (entry) => entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md"),
  );
  const chosen =
    candidates
      .filter((entry) => {
        const parts = entry.path.split("/");
        return parts.length >= 2 && parts[parts.length - 2] === skill.skillId;
      })
      .sort((a, b) => a.path.length - b.path.length)[0] ??
    candidates
      .filter(
        (entry) =>
          entry.path.startsWith(`skills/${skill.skillId}/`) ||
          entry.path.includes(`/skills/${skill.skillId}/`),
      )
      .sort((a, b) => a.path.length - b.path.length)[0] ??
    (candidates.length === 1 && candidates[0]?.path === "SKILL.md" ? candidates[0] : undefined);
  if (!chosen) throw new Error(`SKILL.md not found for ${skill.skillId} in ${skill.source}`);

  const prefix = chosen.path.slice(0, -"SKILL.md".length);
  const installed = files.filter((entry) => entry.path.startsWith(prefix));
  if (installed.length === 0) {
    throw new Error(`SKILL.md not found for ${skill.skillId} in ${skill.source}`);
  }
  if (installed.length > MAX_SKILL_FILES) {
    throw new Error(
      `Skill ${skill.skillId} contains too many files (${installed.length} > ${MAX_SKILL_FILES})`,
    );
  }

  // Pre-validate all archive paths, symlink modes, and declared sizes before
  // touching the filesystem or downloading files.
  const planned: Array<{ entry: TreeEntry; segments: string[] }> = [];
  let declaredTotal = 0;
  for (const entry of installed) {
    if (entry.mode === "120000") {
      throw new Error(`Refusing symlink entry in skill archive: ${entry.path}`);
    }
    validateRelativeSegments(entry.path, entry.path);
    const relative = entry.path.slice(prefix.length);
    const segments = validateRelativeSegments(relative, entry.path);
    if (typeof entry.size === "number") {
      if (entry.size > MAX_FILE_BYTES) {
        throw new Error(
          `File ${entry.path} exceeds maximum allowed size (${entry.size} > ${MAX_FILE_BYTES} bytes)`,
        );
      }
      declaredTotal += entry.size;
      if (declaredTotal > MAX_TOTAL_BYTES) {
        throw new Error(
          `Skill ${skill.skillId} exceeds maximum total size (${MAX_TOTAL_BYTES} bytes)`,
        );
      }
    }
    planned.push({ entry, segments });
  }

  const baseDir = join(homedir(), ".claude", "skills");
  await mkdir(baseDir, { recursive: true });
  const realBaseDir = await realpath(baseDir);
  const directory = join(realBaseDir, skill.skillId);
  if (dirname(directory) !== realBaseDir || basename(directory) !== skill.skillId) {
    throw new Error(`Invalid destination path for skill: ${skill.skillId}`);
  }

  const stagingDir = await mkdtemp(join(realBaseDir, `.${skill.skillId}.staging-`));
  let stagedMoved = false;
  try {
    const realStagingDir = await realpath(stagingDir);
    let totalBytes = 0;
    for (const { entry, segments } of planned) {
      const target = resolve(realStagingDir, ...segments);
      if (!isStrictlyInside(realStagingDir, target)) {
        throw new Error(`Path escapes staging directory: ${entry.path}`);
      }
      const encodedPath = entry.path
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const response = await fetch(
        `https://raw.githubusercontent.com/${encodedOwner}/${encodedRepo}/${encodeURIComponent(sha)}/${encodedPath}`,
        {
          headers: { "user-agent": "cletus" },
          ...(signal ? { signal } : {}),
        },
      );
      if (!response.ok) {
        throw new Error(`Failed to download ${entry.path}: ${response.status}`);
      }
      const data = await readResponseWithLimit(
        response,
        MAX_FILE_BYTES,
        MAX_TOTAL_BYTES - totalBytes,
        entry.path,
      );
      totalBytes += data.byteLength;

      const parentDir = dirname(target);
      await mkdir(parentDir, { recursive: true });
      const realParent = await realpath(parentDir);
      if (!isInside(realStagingDir, realParent)) {
        throw new Error(`Resolved parent escapes staging directory: ${entry.path}`);
      }
      const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0);
      const handle = await open(target, flags, 0o644);
      try {
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
      const realTarget = await realpath(target);
      if (!isStrictlyInside(realStagingDir, realTarget)) {
        throw new Error(`Resolved target escapes staging directory: ${entry.path}`);
      }
    }

    await readFile(join(realStagingDir, "SKILL.md"), "utf8");

    let backupDir: string | undefined;
    let hasExisting = false;
    try {
      await lstat(directory);
      hasExisting = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (hasExisting) {
      backupDir = join(
        realBaseDir,
        `.${skill.skillId}.backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      await rename(directory, backupDir);
    }
    try {
      await rename(stagingDir, directory);
      stagedMoved = true;
    } catch (error) {
      if (backupDir) {
        await rename(backupDir, directory).catch(() => undefined);
      }
      throw error;
    }
    if (backupDir) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return directory;
  } finally {
    if (!stagedMoved) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
