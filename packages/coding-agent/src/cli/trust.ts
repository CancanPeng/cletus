import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "../config.js";
import { realResolve } from "../permissions/sandbox.js";
import { askYesNo } from "./helpers.js";

/** All trust-gated project resource locations checked before loading project code/prompts/skills. */
export const PROJECT_RESOURCE_PATHS: readonly (readonly string[])[] = [
  [".cletus", "extensions"],
  [".cletus", "skills"],
  [".cletus", "prompts"],
  [".cletus", "agents"],
  [".cletus", "mcp.json"],
  [".agents", "skills"],
  [".claude", "skills"],
];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function trustFile(home: string): string {
  return join(home, "trust.json");
}

export async function readTrust(home: string): Promise<Record<string, boolean>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(trustFile(home), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const trust: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (typeof value === "boolean") trust[key] = value;
    }
    return trust;
  } catch {
    return {};
  }
}

export async function projectHasResources(cwd: string): Promise<boolean> {
  const canonical = await realResolve(cwd);
  for (const segments of PROJECT_RESOURCE_PATHS) {
    if (await exists(join(canonical, ...segments))) return true;
  }
  return false;
}

async function lookupTrust(
  trust: Record<string, boolean>,
  cwd: string,
): Promise<{ canonical: string; trusted: boolean | undefined; legacyKey: string | undefined }> {
  const canonical = await realResolve(cwd);
  if (Object.hasOwn(trust, canonical)) {
    return { canonical, trusted: trust[canonical], legacyKey: undefined };
  }
  // Fall back to legacy non-canonical keys (e.g. symlink path or raw cwd).
  const resolved = resolve(cwd);
  for (const candidate of [resolved, cwd]) {
    if (candidate !== canonical && Object.hasOwn(trust, candidate)) {
      return { canonical, trusted: trust[candidate], legacyKey: candidate };
    }
  }
  return { canonical, trusted: undefined, legacyKey: undefined };
}

export async function isProjectTrusted(cwd: string, home: string): Promise<boolean> {
  const trust = await readTrust(home);
  const { trusted } = await lookupTrust(trust, cwd);
  return trusted === true;
}

export async function decideTrust(
  cwd: string,
  home: string,
  tui: boolean,
  forceTrust: boolean,
  confirm: (question: string) => Promise<boolean> = askYesNo,
): Promise<boolean> {
  if (forceTrust) return true;
  if (!(await projectHasResources(cwd))) return false;
  const trust = await readTrust(home);
  const { canonical, trusted, legacyKey } = await lookupTrust(trust, cwd);
  if (trusted !== undefined) {
    if (legacyKey !== undefined) {
      trust[canonical] = trusted;
      delete trust[legacyKey];
      await writeJsonAtomic(trustFile(home), trust);
    }
    return trusted === true;
  }
  if (!tui) return false;
  const accepted = await confirm(`Trust project resources in ${canonical}?`);
  trust[canonical] = accepted;
  await writeJsonAtomic(trustFile(home), trust);
  return accepted;
}
