import { parseArgs } from "node:util";

declare const __CLETUS_VERSION__: string | undefined;
// Injected by scripts/bundle.mjs; the literal keeps unbundled runs working.
export const VERSION =
  typeof __CLETUS_VERSION__ === "string" ? __CLETUS_VERSION__ : "0.1.0";

export const BUILTIN_COMMANDS = [
  "help",
  "quit",
  "new",
  "resume",
  "fork",
  "compact",
  "context",
  "model",
  "theme",
  "symbols",
  "keys",
  "skills",
  "agents",
  "permissions",
  "yolo",
  "thinking",
  "verbose",
  "mcp",
  "reload",
];

export const BUILTIN_TOOLS = [
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "find",
  "ls",
  "curl",
  "web_search",
  "task",
];

export function helpText(): string {
  return `cletus ${VERSION}

Usage: cletus [prompt] [options]

Options:
  -p, --print            Run once and print the final text
      --json             Emit AgentEvent JSONL (implies --print)
      --model <ref>      Model reference (provider/id)
      --resume <id>      Resume a session by id
      --continue         Continue the most recent session in this cwd
      --yolo             Skip all permission confirmations
      --trust            Trust project .cletus resources
      --no-extensions    Do not load extensions
      --cwd <path>       Working directory
      --max-turns <n>    Turns before the agent pauses to continue (default 500)
      --version          Print version
  -h, --help             Print help

Subcommands:
  cletus mcp add|list|remove
  cletus sessions list
  cletus skills list|set|enable|disable
  cletus permissions list|add|remove|reset
  cletus import-pi [--from <piHome>] [--force]`;
}

export type ParsedCliArgs = {
  print: boolean;
  json: boolean;
  model: string | undefined;
  resume: string | undefined;
  continue: boolean;
  yolo: boolean;
  trust: boolean;
  noExtensions: boolean;
  cwd: string | undefined;
  maxTurns: string | undefined;
  version: boolean;
  help: boolean;
  prompt: string;
};

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      print: { type: "boolean", short: "p" },
      json: { type: "boolean" },
      model: { type: "string" },
      resume: { type: "string" },
      continue: { type: "boolean" },
      yolo: { type: "boolean" },
      trust: { type: "boolean" },
      "no-extensions": { type: "boolean" },
      cwd: { type: "string" },
      "max-turns": { type: "string" },
      version: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  return {
    print: parsed.values.print === true,
    json: parsed.values.json === true,
    model: parsed.values.model,
    resume: parsed.values.resume,
    continue: parsed.values.continue === true,
    yolo: parsed.values.yolo === true,
    trust: parsed.values.trust === true,
    noExtensions: parsed.values["no-extensions"] === true,
    cwd: parsed.values.cwd,
    maxTurns: parsed.values["max-turns"],
    version: parsed.values.version === true,
    help: parsed.values.help === true,
    prompt: parsed.positionals.join(" ").trim(),
  };
}
