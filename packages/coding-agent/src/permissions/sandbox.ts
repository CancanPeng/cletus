import { readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

export type SandboxOptions = {
  cwd: string;
  readOnlyRoots: string[];
};

const MAX_SYMLINK_DEPTH = 40;

export function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

export function isStrictlyInside(parent: string, child: string): boolean {
  return child !== parent && child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

export async function realResolve(target: string, depth = 0): Promise<string> {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Too many levels of symbolic links: ${target}`);
  }
  const absolute = resolve(target);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      // If `current` is a dangling symlink (or symlink loop), follow its target
      // relative to the real parent directory so callers see its true destination.
      try {
        const linkTarget = await readlink(current);
        const realParent = await realpath(dirname(current));
        const next = resolve(realParent, linkTarget);
        const combined = tail.length > 0 ? join(next, ...tail.reverse()) : next;
        return await realResolve(combined, depth + 1);
      } catch (linkError) {
        if (
          linkError instanceof Error &&
          linkError.message.startsWith("Too many levels of symbolic links:")
        ) {
          throw linkError;
        }
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}

export async function resolveRead(
  opts: SandboxOptions,
  input: string,
): Promise<string> {
  const cwd = await realResolve(opts.cwd);
  const target = await realResolve(resolve(opts.cwd, input));
  const roots = await Promise.all(opts.readOnlyRoots.map((root) => realResolve(root)));
  if (isInside(cwd, target) || roots.some((root) => isInside(root, target))) {
    return target;
  }
  throw new Error(`Path outside allowed roots: ${target}`);
}

export async function resolveWrite(
  opts: SandboxOptions,
  input: string,
): Promise<string> {
  const cwd = await realResolve(opts.cwd);
  const target = await realResolve(resolve(opts.cwd, input));
  if (!isInside(cwd, target)) {
    throw new Error(`Path outside allowed roots: ${target}`);
  }
  if (target === cwd) {
    throw new Error(`Refusing to write to workspace root: ${target}`);
  }
  // Check target path segments (not just relative(cwd, target)) so a cwd
  // inside .git cannot bypass .git protection. Case-insensitive filesystems
  // (macOS/Windows) resolve .GIT to .git.
  if (target.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) {
    throw new Error("Refusing to modify .git");
  }
  return target;
}