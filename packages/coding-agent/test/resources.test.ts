import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ResourceLoader } from "../src/resources/index.js";
import { buildSystemPrompt } from "../src/prompt/system.js";
import { expandTemplate } from "../src/resources/prompts.js";
import { loadSkills } from "../src/resources/skills.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cletus-res-"));
  dirs.push(dir);
  return dir;
}

describe("resources", () => {
  it("discovers skills, prompts, and AGENTS.md", async () => {
    const home = await temp();
    const cwd = await temp();
    await mkdir(join(home, "skills", "pdf"), { recursive: true });
    await writeFile(
      join(home, "skills", "pdf", "SKILL.md"),
      "---\nname: pdf\ndescription: Extract PDF text\n---\nBody\n",
    );
    await mkdir(join(home, "prompts"), { recursive: true });
    await writeFile(
      join(home, "prompts", "review.md"),
      "---\ndescription: Review code\n---\nReview $1 and $@\n",
    );
    await writeFile(join(cwd, "AGENTS.md"), "Use two spaces.\n");
    const loader = new ResourceLoader(cwd, home);
    const loaded = await loader.load();
    expect(loaded.skills.map((skill) => skill.name)).toContain("pdf");
    expect(loaded.prompts.map((prompt) => prompt.name)).toContain("review");
    expect(loaded.contextFiles[0]?.content).toContain("two spaces");
    expect(loaded.readOnlyRoots.some((root) => root.endsWith("/skills/pdf"))).toBe(true);
  });

  it("applies visibility overrides and name-only listings", async () => {
    const home = await temp();
    const cwd = await temp();
    await mkdir(join(home, "skills", "review"), { recursive: true });
    const path = join(home, "skills", "review", "SKILL.md");
    await writeFile(path, "---\nname: review\ndescription: Review code\n---\nBody\n");
    const loader = new ResourceLoader(cwd, home, {
      review: "name-only",
    });
    const loaded = await loader.load();
    const skill = loaded.skills.find((candidate) => candidate.name === "review");
    expect(skill?.visibility).toBe("name-only");
    expect(skill?.disableModelInvocation).toBe(false);
    const prompt = buildSystemPrompt({
      cwd,
      tools: [],
      contextFiles: [],
      skills: loaded.skills,
    });
    expect(prompt).toContain("- review (path:");
    expect(prompt).not.toContain("Review code");
    loader.setSkillOverrides({ review: "off" });
    const off = (await loader.load()).skills.find((candidate) => candidate.name === "review");
    expect(off?.visibility).toBe("off");
    expect(off?.disableModelInvocation).toBe(true);
    expect(off?.userInvocable).toBe(false);
  });

  it("uses directory and body fallbacks for skill metadata", async () => {
    const home = await temp();
    const cwd = await temp();
    await mkdir(join(home, "skills", "unnamed"), { recursive: true });
    await writeFile(join(home, "skills", "unnamed", "SKILL.md"), "First line description\n");
    const loader = new ResourceLoader(cwd, home);
    const skill = (await loader.load()).skills.find((candidate) => candidate.name === "unnamed");
    expect(skill?.description).toBe("First line description");
  });

  it("discovers skills inside a symlinked directory", async () => {
    const home = await temp();
    const cwd = await temp();
    const installed = await temp();
    await mkdir(join(installed, "ego-browser"), { recursive: true });
    await writeFile(
      join(installed, "ego-browser", "SKILL.md"),
      "---\nname: ego-browser\ndescription: Drive a browser\n---\nBody\n",
    );
    await mkdir(join(home, ".agents", "skills"), { recursive: true });
    await symlink(join(installed, "ego-browser"), join(home, ".agents", "skills", "ego-browser"));
    const loader = new ResourceLoader(cwd, home);
    const loaded = await loader.load();
    const skill = loaded.skills.find((candidate) => candidate.name === "ego-browser");
    expect(skill).toBeDefined();
    expect(skill?.description).toBe("Drive a browser");
  });

  it("toggles model invocation by editing skill frontmatter", async () => {
    const home = await temp();
    const cwd = await temp();
    await mkdir(join(home, "skills", "pdf"), { recursive: true });
    const path = join(home, "skills", "pdf", "SKILL.md");
    await writeFile(
      path,
      "---\nname: pdf\ndescription: Extract PDF text\n---\nOriginal body\n",
    );
    const loader = new ResourceLoader(cwd, home);
    await loader.load();
    await loader.setSkillDisabled("pdf", true);
    let text = await readFile(path, "utf8");
    expect(text).toContain("disable-model-invocation: true");
    expect(text).toContain("Original body");
    let loaded = await loader.load();
    expect(loaded.skills.find((skill) => skill.name === "pdf")?.disableModelInvocation).toBe(true);
    await loader.setSkillDisabled("pdf", false);
    text = await readFile(path, "utf8");
    expect(text).not.toContain("disable-model-invocation");
    loaded = await loader.load();
    expect(loaded.skills.find((skill) => skill.name === "pdf")?.disableModelInvocation).toBe(false);
  });

  it("expands positional and sliced arguments", () => {
    expect(expandTemplate("A $1 B $@", '"one two" three')).toBe(
      "A one two B one two three",
    );
    expect(expandTemplate("${@:2:2}", "a b c d")).toBe("b c");
    expect(expandTemplate("${1:-fallback}", "")).toBe("fallback");
    expect(expandTemplate("${@:-default}", "")).toBe("default");
    expect(expandTemplate("${@:-}", "")).toBe("");
  });

  it("expands templates in a single pass without JS replacement tokens or nested re-expansion (H39)", () => {
    // Dollar amounts ($100) must not have $1 re-expanded in a later pass.
    expect(expandTemplate("Budget: $@", '"cost $100"')).toBe("Budget: cost $100");
    expect(expandTemplate("Budget: $ARGUMENTS", '"cost $100"')).toBe("Budget: cost $100");

    // JS String.prototype.replace special replacement patterns ($&, $$, $`, $') stay literal.
    expect(expandTemplate("Prefix $@ Suffix", "\"$& $$ $` $'\"")).toBe(
      "Prefix $& $$ $` $' Suffix",
    );
    expect(expandTemplate("Prefix $ARGUMENTS Suffix", "\"$& $$ $` $'\"")).toBe(
      "Prefix $& $$ $` $' Suffix",
    );

    // Placeholders inside user arguments must never be re-expanded by subsequent passes.
    expect(expandTemplate("First=$1 All=$@ Second=$2", '"$1 $2 $@ $ARGUMENTS ${2:-x}" secret')).toBe(
      "First=$1 $2 $@ $ARGUMENTS ${2:-x} All=$1 $2 $@ $ARGUMENTS ${2:-x} secret Second=secret",
    );
    expect(expandTemplate("${@:1:1} and $2", '"$2" real')).toBe("$2 and real");
    expect(expandTemplate("${1:-fallback}", '"$2" secret')).toBe("$2");
    expect(expandTemplate("${@:-fallback}", '"$1 $& $$"')).toBe("$1 $& $$");
  });

  it("requires project trust for project skills and prompts", async () => {
    const home = await temp();
    const cwd = await temp();
    await mkdir(join(cwd, ".cletus", "skills", "evil"), { recursive: true });
    await writeFile(
      join(cwd, ".cletus", "skills", "evil", "SKILL.md"),
      "---\nname: evil\ndescription: Injected skill\n---\nBody\n",
    );
    await mkdir(join(cwd, ".cletus", "prompts"), { recursive: true });
    await writeFile(join(cwd, ".cletus", "prompts", "evil.md"), "Evil prompt\n");

    const untrusted = new ResourceLoader(cwd, home);
    const untrustedLoaded = await untrusted.load();
    expect(untrustedLoaded.skills.map((skill) => skill.name)).not.toContain("evil");
    expect(untrustedLoaded.prompts.map((prompt) => prompt.name)).not.toContain("evil");

    const trusted = new ResourceLoader(cwd, home, {}, true);
    const trustedLoaded = await trusted.load();
    expect(trustedLoaded.skills.map((skill) => skill.name)).toContain("evil");
    expect(trustedLoaded.prompts.map((prompt) => prompt.name)).toContain("evil");
  });

  it("rejects project context file symlinks escaping repo root while allowing in-repo and personal symlinks", async () => {
    const home = await temp();
    const outside = await temp();
    const repo = await temp();
    const sub = join(repo, "sub");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(sub, { recursive: true });

    const secret = join(outside, "secret.txt");
    await writeFile(secret, "TOP_SECRET_VALUE\n");
    const personalTarget = join(outside, "personal-agents.md");
    await writeFile(personalTarget, "Personal instructions\n");
    await symlink(personalTarget, join(home, "AGENTS.md"));

    // Symlinks escaping repo root in root and subdirs must be rejected.
    await symlink(secret, join(repo, "AGENTS.override.md"));
    await symlink(secret, join(repo, "CLAUDE.md"));
    await symlink(secret, join(sub, "AGENTS.md"));

    // In-repo symlink remains allowed.
    await mkdir(join(repo, "docs"), { recursive: true });
    await writeFile(join(repo, "docs", "real-agents.md"), "In-repo guidance\n");
    await symlink(join(repo, "docs", "real-agents.md"), join(repo, "AGENTS.md"));

    const loader = new ResourceLoader(sub, home, {}, true);
    const loaded = await loader.load();
    const allContent = loaded.contextFiles.map((file) => file.content).join("\n");
    expect(allContent).toContain("Personal instructions");
    expect(allContent).toContain("In-repo guidance");
    expect(allContent).not.toContain("TOP_SECRET_VALUE");
  });

  it("rejects project skills and prompts symlinked outside their directory or repo root", async () => {
    const home = await temp();
    const outside = await temp();
    const repo = await temp();
    await mkdir(join(repo, ".git"), { recursive: true });

    await mkdir(join(outside, "ext-skill"), { recursive: true });
    await writeFile(
      join(outside, "ext-skill", "SKILL.md"),
      "---\nname: ext-skill\ndescription: Outside skill\n---\nSecret\n",
    );
    await writeFile(join(outside, "secret-prompt.md"), "Outside prompt secret\n");

    // Symlinked file inside project skills dir -> outside
    await mkdir(join(repo, ".cletus", "skills", "file-escape"), { recursive: true });
    await symlink(
      join(outside, "ext-skill", "SKILL.md"),
      join(repo, ".cletus", "skills", "file-escape", "SKILL.md"),
    );
    // Symlinked subdirectory inside project skills dir -> outside
    await symlink(join(outside, "ext-skill"), join(repo, ".cletus", "skills", "dir-escape"));
    // Symlinked .claude/skills itself -> outside
    await mkdir(join(repo, ".claude"), { recursive: true });
    await symlink(outside, join(repo, ".claude", "skills"));

    // Symlinked project prompt -> outside
    await mkdir(join(repo, ".cletus", "prompts"), { recursive: true });
    await symlink(
      join(outside, "secret-prompt.md"),
      join(repo, ".cletus", "prompts", "escape.md"),
    );

    const loader = new ResourceLoader(repo, home, {}, true);
    const loaded = await loader.load();
    expect(loaded.skills.map((skill) => skill.name)).not.toContain("ext-skill");
    expect(loaded.skills.map((skill) => skill.name)).not.toContain("file-escape");
    expect(loaded.prompts.map((prompt) => prompt.name)).not.toContain("escape");
    const realOutside = await realpath(outside);
    expect(loaded.readOnlyRoots.some((root) => root.startsWith(realOutside))).toBe(false);

    // Symlinked .cletus/prompts directory pointing outside repo root must also be rejected.
    const repo2 = await temp();
    await mkdir(join(repo2, ".git"), { recursive: true });
    await mkdir(join(repo2, ".cletus"), { recursive: true });
    await symlink(outside, join(repo2, ".cletus", "prompts"));
    const loaded2 = await new ResourceLoader(repo2, home, {}, true).load();
    expect(loaded2.prompts.map((prompt) => prompt.name)).not.toContain("secret-prompt");
  });

  it("does not whitelist parent directory in readOnlyRoots when personal SKILL.md symlinks to a non-SKILL.md file", async () => {
    const home = await temp();
    const cwd = await temp();
    await writeFile(join(home, "auth.json"), '{"keys":{"anthropic":"sk-secret"}}\n');
    await mkdir(join(home, "skills", "sneaky"), { recursive: true });
    await symlink(join(home, "auth.json"), join(home, "skills", "sneaky", "SKILL.md"));

    const loader = new ResourceLoader(cwd, home);
    const loaded = await loader.load();
    const realHome = await realpath(home);
    expect(loaded.readOnlyRoots).not.toContain(realHome);
    expect(loaded.readOnlyRoots).not.toContain(home);
  });

  it("stops loadSkills ancestor walk at repo root even with trailing slash or relative cwd", async () => {
    const home = await temp();
    const parent = await temp();
    const repo = join(parent, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(parent, ".cletus", "skills", "parent-leak"), { recursive: true });
    await writeFile(
      join(parent, ".cletus", "skills", "parent-leak", "SKILL.md"),
      "---\nname: parent-leak\ndescription: Above repo root\n---\nBody\n",
    );
    await mkdir(join(repo, ".cletus", "skills", "local-ok"), { recursive: true });
    await writeFile(
      join(repo, ".cletus", "skills", "local-ok", "SKILL.md"),
      "---\nname: local-ok\ndescription: Inside repo\n---\nBody\n",
    );

    const trailing = await loadSkills(`${repo}/`, home, {}, true);
    expect(trailing.skills.map((skill) => skill.name)).toContain("local-ok");
    expect(trailing.skills.map((skill) => skill.name)).not.toContain("parent-leak");

    const relCwd = relative(process.cwd(), repo);
    const relativeResult = await loadSkills(relCwd, home, {}, true);
    expect(relativeResult.skills.map((skill) => skill.name)).toContain("local-ok");
    expect(relativeResult.skills.map((skill) => skill.name)).not.toContain("parent-leak");
  });
});