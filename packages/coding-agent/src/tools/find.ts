import { lstat, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, matchesGlob } from "node:path";
import type { AgentTool, ToolResult } from "@cletus/agent";
import type { PermissionPolicy } from "../permissions/policy.js";

const EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist"]);
const HAS_GLOB_META = /[*?[{()\\!+@]/;
const MAX_DEPTH = 64;
const MAX_VISITED_ENTRIES = 100_000;

export function createFindTool(deps: {
  policy: PermissionPolicy;
  cwd: string;
}): AgentTool {
  return {
    name: "find",
    snippet: "Find files by glob pattern",
    description: "Find files by glob pattern.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        limit: { type: "number" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async execute(params, ctx): Promise<ToolResult> {
      if (ctx.signal.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: "Search aborted" }],
        };
      }
      const rawPattern = String(params["pattern"] ?? "");
      if (!rawPattern || isAbsolute(rawPattern) || rawPattern.split(/[\\/]/).includes("..")) {
        return {
          isError: true,
          content: [{ type: "text", text: "Pattern must be relative and stay inside the search path" }],
        };
      }
      const normalizedPattern = rawPattern
        .replace(/\\/g, "/")
        .split("/")
        .filter((part) => part !== "" && part !== ".")
        .join("/");
      if (!normalizedPattern) {
        return {
          isError: true,
          content: [{ type: "text", text: "Pattern must be relative and stay inside the search path" }],
        };
      }

      const input = typeof params["path"] === "string" ? params["path"] : deps.cwd;
      const rawLimit = Number(params["limit"] ?? 100);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), 500)
        : 100;
      const searchPath = await deps.policy.resolveRead(input);

      let rootInfo;
      try {
        rootInfo = await stat(searchPath);
      } catch {
        return { content: [{ type: "text", text: "No files found" }] };
      }
      if (!rootInfo.isDirectory()) {
        return { content: [{ type: "text", text: "No files found" }] };
      }

      const segments = normalizedPattern.split("/");
      const staticPrefix: string[] = [];
      for (const seg of segments) {
        if (HAS_GLOB_META.test(seg)) break;
        staticPrefix.push(seg);
      }
      const noGlobs = staticPrefix.length === segments.length;
      const shallowOnly = !normalizedPattern.includes("/") && !normalizedPattern.includes("**");

      const found: string[] = [];
      const ancestors = new Set<string>([searchPath]);
      let visitedEntries = 0;
      let aborted = false;

      const walk = async (dirPath: string, relDir: string, depth: number): Promise<void> => {
        if (ctx.signal.aborted) {
          aborted = true;
          return;
        }
        if (depth > MAX_DEPTH || visitedEntries >= MAX_VISITED_ENTRIES) return;

        let entries;
        try {
          entries = await readdir(dirPath, { withFileTypes: true });
        } catch {
          return;
        }

        const requiredName = depth < staticPrefix.length ? staticPrefix[depth] : undefined;

        for (const entry of entries) {
          if (ctx.signal.aborted) {
            aborted = true;
            return;
          }
          if (visitedEntries >= MAX_VISITED_ENTRIES) return;
          visitedEntries += 1;

          const name = entry.name;
          if (EXCLUDED_DIRS.has(name)) continue;
          if (requiredName !== undefined && name !== requiredName) continue;

          const fullPath = join(dirPath, name);
          const relPath = relDir ? `${relDir}/${name}` : name;

          let isSymlink = entry.isSymbolicLink();
          let isDir = entry.isDirectory();
          let isFile = entry.isFile();
          if (!isSymlink && !isDir && !isFile) {
            try {
              const info = await lstat(fullPath);
              isSymlink = info.isSymbolicLink();
              isDir = info.isDirectory();
              isFile = info.isFile();
            } catch {
              continue;
            }
          }

          if (isSymlink) {
            let resolved: string;
            try {
              resolved = await deps.policy.resolveRead(fullPath);
            } catch {
              // Symlink escapes allowed read roots or loops: never traverse or disclose.
              continue;
            }
            let targetInfo;
            try {
              targetInfo = await stat(resolved);
            } catch {
              // Dangling symlink: skip.
              continue;
            }
            if (targetInfo.isDirectory()) {
              if (ancestors.has(resolved)) continue;
              if (shallowOnly || (noGlobs && depth + 1 >= segments.length)) continue;
              ancestors.add(resolved);
              try {
                await walk(resolved, relPath, depth + 1);
              } finally {
                ancestors.delete(resolved);
              }
            } else if (targetInfo.isFile()) {
              if (matchesGlob(relPath, normalizedPattern)) {
                found.push(relPath);
              }
            }
            continue;
          }

          if (isDir) {
            if (shallowOnly || (noGlobs && depth + 1 >= segments.length)) continue;
            let resolvedDir: string;
            try {
              resolvedDir = await deps.policy.resolveRead(fullPath);
            } catch {
              continue;
            }
            if (ancestors.has(resolvedDir)) continue;
            ancestors.add(resolvedDir);
            try {
              await walk(resolvedDir, relPath, depth + 1);
            } finally {
              ancestors.delete(resolvedDir);
            }
            continue;
          }

          if (isFile && matchesGlob(relPath, normalizedPattern)) {
            found.push(relPath);
          }
        }
      };

      await walk(searchPath, "", 0);
      if (aborted || ctx.signal.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: "Search aborted" }],
        };
      }

      found.sort();
      if (found.length === 0) {
        return { content: [{ type: "text", text: "No files found" }] };
      }
      const text = found.slice(0, limit).join("\n");
      return { content: [{ type: "text", text }] };
    },
  };
}