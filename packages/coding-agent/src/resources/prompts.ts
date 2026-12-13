import { glob, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { findRepoRoot, isPathInside } from "./context-files.js";

export type PromptTemplate = {
  name: string;
  description: string;
  path: string;
  template: string;
};

function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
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

export async function loadPrompts(
  cwd: string,
  home: string,
  trustProject = false,
): Promise<PromptTemplate[]> {
  const dirs: Array<{ dir: string; project: boolean }> = [
    { dir: join(home, "prompts"), project: false },
  ];
  let realRoot: string | undefined;
  if (trustProject) {
    const resolvedCwd = resolve(cwd);
    const root = await findRepoRoot(resolvedCwd);
    realRoot = await realpath(root).catch(() => undefined);
    dirs.push({ dir: join(resolvedCwd, ".cletus", "prompts"), project: true });
  }
  const prompts: PromptTemplate[] = [];
  const names = new Set<string>();
  for (const { dir, project } of dirs) {
    let realDir: string | undefined;
    if (project) {
      realDir = await realpath(dir).catch(() => undefined);
      if (!realDir || !realRoot || !isPathInside(realRoot, realDir)) continue;
    }
    let files: string[] = [];
    try {
      for await (const file of glob("*.md", { cwd: dir })) files.push(join(dir, file));
    } catch {
      continue;
    }
    for (const path of files.sort()) {
      let target = path;
      if (project) {
        const real = await realpath(path).catch(() => undefined);
        if (
          !real ||
          !realDir ||
          !realRoot ||
          !isPathInside(realDir, real) ||
          !isPathInside(realRoot, real)
        ) {
          continue;
        }
        target = real;
      }
      const text = await readFile(target, "utf8").catch(() => "");
      if (!text) continue;
      const { meta, body } = parseFrontmatter(text);
      const name = basename(path, ".md");
      if (names.has(name)) continue;
      names.add(name);
      const description =
        typeof meta["description"] === "string"
          ? meta["description"]
          : body.split("\n").find((line) => line.trim().length > 0)?.trim() ?? name;
      prompts.push({ name, description, path, template: body });
    }
  }
  return prompts;
}

function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaping = false;
  for (const char of input) {
    if (escaping) {
      current += char;
      escaping = false;
    } else if (char === "\\") {
      escaping = true;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }
  if (escaping) current += "\\";
  if (current) args.push(current);
  return args;
}

export function expandTemplate(template: string, argsString: string): string {
  const args = splitArgs(argsString);
  const allArgs = args.join(" ");
  return template.replace(
    /\$\{@:(\d+)(?::(\d+))?\}|\$\{(\d+):-([^}]*)\}|\$\{@:-([^}]*)\}|\$@|\$ARGUMENTS|\$([1-9])/g,
    (
      match,
      sliceStart: string | undefined,
      sliceLen: string | undefined,
      posDefaultIndex: string | undefined,
      posDefaultFallback: string | undefined,
      allDefaultFallback: string | undefined,
      posIndex: string | undefined,
    ) => {
      if (sliceStart !== undefined) {
        const start = Math.max(0, Number(sliceStart) - 1);
        const selected =
          sliceLen !== undefined
            ? args.slice(start, start + Number(sliceLen))
            : args.slice(start);
        return selected.join(" ");
      }
      if (posDefaultIndex !== undefined) {
        const value = args[Number(posDefaultIndex) - 1];
        return value ? value : (posDefaultFallback ?? "");
      }
      if (allDefaultFallback !== undefined) {
        return args.length > 0 ? allArgs : allDefaultFallback;
      }
      if (posIndex !== undefined) {
        return args[Number(posIndex) - 1] ?? "";
      }
      if (match === "$@" || match === "$ARGUMENTS") {
        return allArgs;
      }
      return match;
    },
  );
}