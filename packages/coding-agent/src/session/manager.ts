import { appendFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { AgentMessage, JsonValue } from "@cletus/agent";
import type { ImageAttachment } from "@cletus/ai";
import { ConfigError } from "../config.js";
import type {
  CompactionEntry,
  CustomEntry,
  MessageEntry,
  ModelChangeEntry,
  SessionEntry,
  SessionInfo,
} from "./types.js";

export function encodeCwd(cwd: string): string {
  // Escape existing dashes first so the mapping stays injective
  // (/a/b and /a-b must not share a session directory).
  return cwd.replace(/^[/\\]/, "").replace(/-/g, "--").replace(/[/\\:]/g, "-");
}

function legacyEncodeCwd(cwd: string): string {
  return cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
}

export function sessionDir(cwd: string, home = process.env["CLETUS_HOME"] ?? join(homedir(), ".cletus")): string {
  return join(home, "sessions", `--${encodeCwd(cwd)}--`);
}

/** Pre-0.1.1 directory format, kept readable so old sessions stay resumable. */
function legacySessionDir(cwd: string, home: string): string {
  return join(home, "sessions", `--${legacyEncodeCwd(cwd)}--`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isValidAssistantContentBlock(block: unknown): boolean {
  if (!isPlainObject(block) || typeof block["type"] !== "string") return false;
  switch (block["type"]) {
    case "text":
      return typeof block["text"] === "string";
    case "thinking":
      return (
        typeof block["thinking"] === "string" &&
        (block["signature"] === undefined || typeof block["signature"] === "string")
      );
    case "redacted_thinking":
      return typeof block["data"] === "string";
    case "toolCall":
      return (
        typeof block["id"] === "string" &&
        typeof block["name"] === "string" &&
        isPlainObject(block["arguments"])
      );
    default:
      return false;
  }
}

function isValidToolContentBlock(block: unknown): boolean {
  if (!isPlainObject(block) || typeof block["type"] !== "string") return false;
  switch (block["type"]) {
    case "text":
      return typeof block["text"] === "string";
    case "image":
      return (
        (block["mediaType"] === "image/png" || block["mediaType"] === "image/jpeg") &&
        typeof block["path"] === "string"
      );
    default:
      return false;
  }
}

function isValidAgentMessage(value: unknown): value is AgentMessage {
  if (!isPlainObject(value) || typeof value["role"] !== "string") return false;
  if (typeof value["timestamp"] !== "number" || !Number.isFinite(value["timestamp"])) return false;
  switch (value["role"]) {
    case "system":
      return typeof value["content"] === "string";
    case "user":
      if (typeof value["content"] !== "string") return false;
      if (value["images"] !== undefined) {
        if (!Array.isArray(value["images"])) return false;
        for (const image of value["images"]) {
          if (
            !isPlainObject(image) ||
            (image["mediaType"] !== "image/png" && image["mediaType"] !== "image/jpeg") ||
            typeof image["path"] !== "string"
          ) {
            return false;
          }
        }
      }
      return true;
    case "assistant": {
      if (
        !Array.isArray(value["content"]) ||
        !value["content"].every(isValidAssistantContentBlock) ||
        typeof value["provider"] !== "string" ||
        typeof value["model"] !== "string" ||
        typeof value["stopReason"] !== "string"
      ) {
        return false;
      }
      if (value["errorMessage"] !== undefined && typeof value["errorMessage"] !== "string") {
        return false;
      }
      const usage = value["usage"];
      if (!isPlainObject(usage)) return false;
      return (
        typeof usage["input"] === "number" &&
        typeof usage["output"] === "number" &&
        typeof usage["cacheRead"] === "number" &&
        typeof usage["cacheWrite"] === "number" &&
        typeof usage["totalTokens"] === "number"
      );
    }
    case "toolResult":
      return (
        typeof value["toolCallId"] === "string" &&
        typeof value["toolName"] === "string" &&
        Array.isArray(value["content"]) &&
        value["content"].every(isValidToolContentBlock) &&
        typeof value["isError"] === "boolean"
      );
    case "custom":
      return (
        typeof value["customType"] === "string" &&
        typeof value["content"] === "string" &&
        (value["display"] === undefined || typeof value["display"] === "boolean")
      );
    default:
      return false;
  }
}

function isSessionEntry(value: unknown): value is SessionEntry {
  if (!isPlainObject(value) || typeof value["type"] !== "string") return false;
  if (value["type"] === "session") {
    return (
      typeof value["version"] === "number" &&
      isNonEmptyString(value["id"]) &&
      typeof value["timestamp"] === "string" &&
      typeof value["cwd"] === "string" &&
      (value["parentSession"] === undefined || typeof value["parentSession"] === "string")
    );
  }
  if (
    !isNonEmptyString(value["id"]) ||
    (value["parentId"] !== null && typeof value["parentId"] !== "string") ||
    typeof value["timestamp"] !== "string"
  ) {
    return false;
  }
  switch (value["type"]) {
    case "message":
      return isValidAgentMessage(value["message"]);
    case "model_change":
      return isNonEmptyString(value["ref"]);
    case "compaction":
      return (
        typeof value["summary"] === "string" &&
        isNonEmptyString(value["firstKeptEntryId"]) &&
        typeof value["tokensBefore"] === "number" &&
        Number.isFinite(value["tokensBefore"])
      );
    case "custom":
      return (
        typeof value["customType"] === "string" &&
        "data" in value &&
        value["data"] !== undefined
      );
    default:
      return false;
  }
}

export class SessionManager {
  readonly sessionId: string;
  readonly filePath: string | null;
  readonly cwd: string;
  private readonly home: string;
  private entries: SessionEntry[] = [];
  private leaf: string | null = null;
  private readonly ids = new Set<string>();
  private appendChain: Promise<void> = Promise.resolve();

  private constructor(
    cwd: string,
    home: string,
    sessionId: string,
    filePath: string | null,
  ) {
    this.cwd = cwd;
    this.home = home;
    this.sessionId = sessionId;
    this.filePath = filePath;
  }

  static async create(
    cwd: string,
    opts: { home?: string; sessionId?: string; parentSession?: string } = {},
  ): Promise<SessionManager> {
    const home = opts.home ?? process.env["CLETUS_HOME"] ?? join(homedir(), ".cletus");
    const dir = sessionDir(cwd, home);
    await mkdir(dir, { recursive: true });
    const sessionId = opts.sessionId ?? randomUUID();
    const header: SessionEntry = {
      type: "session",
      version: 1,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd,
      ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
    };
    const filePath = join(dir, `${Date.now()}_${sessionId}.jsonl`);
    await writeFile(filePath, `${JSON.stringify(header)}\n`, "utf8");
    const manager = new SessionManager(cwd, home, sessionId, filePath);
    return manager;
  }

  static async open(filePath: string): Promise<SessionManager> {
    const text = await readFile(filePath, "utf8");
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    let header: SessionEntry | undefined;
    const entries: SessionEntry[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        process.stderr.write(`Warning: skipping malformed session line in ${filePath}\n`);
        continue;
      }
      if (!isSessionEntry(parsed)) {
        process.stderr.write(`Warning: skipping unknown session entry in ${filePath}\n`);
        continue;
      }
      if (!header) {
        if (parsed.type !== "session") {
          throw new Error("Invalid session file: missing header");
        }
        if (parsed.version !== 1) {
          throw new Error(`Unsupported session version: ${parsed.version}`);
        }
        header = parsed;
        continue;
      }
      if (parsed.type === "session") continue;
      entries.push(parsed);
    }
    if (!header || header.type !== "session") {
      throw new Error("Invalid session file: missing header");
    }
    if (text.length > 0 && !text.endsWith("\n")) {
      // Ensure a crashed/unterminated trailing line never glues onto future appends.
      await appendFile(filePath, "\n", "utf8");
    }
    const validIds = new Set(entries.map((entry) => entry.id));
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (entry.type !== "session" && entry.parentId !== null && !validIds.has(entry.parentId)) {
        const fallbackParent = index > 0 ? entries[index - 1]!.id : null;
        process.stderr.write(
          `Warning: re-linking orphaned entry ${entry.id} (missing parent ${entry.parentId}) in ${filePath}\n`,
        );
        entries[index] = { ...entry, parentId: fallbackParent };
      }
    }
    const home = process.env["CLETUS_HOME"] ?? join(homedir(), ".cletus");
    const manager = new SessionManager(header.cwd, home, header.id, filePath);
    manager.entries = entries;
    manager.leaf = entries[entries.length - 1]?.id ?? null;
    for (const entry of entries) manager.ids.add(entry.id);
    return manager;
  }

  static inMemory(cwd: string): SessionManager {
    const header: SessionEntry = {
      type: "session",
      version: 1,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      cwd,
    };
    return new SessionManager(cwd, process.env["CLETUS_HOME"] ?? join(homedir(), ".cletus"), header.id, null);
  }

  static async list(
    cwd: string,
    opts: { home?: string; limit?: number } = {},
  ): Promise<SessionInfo[]> {
    const home = opts.home ?? process.env["CLETUS_HOME"] ?? join(homedir(), ".cletus");
    const dirs = [sessionDir(cwd, home)];
    const legacy = legacySessionDir(cwd, home);
    if (legacy !== dirs[0]) dirs.push(legacy);
    const candidates: string[] = [];
    for (const dir of dirs) {
      try {
        for (const name of await readdir(dir)) {
          if (name.endsWith(".jsonl")) candidates.push(join(dir, name));
        }
      } catch {
        // missing directory
      }
    }
    const infos: Array<SessionInfo & { mtime: number }> = [];
    for (const filePath of candidates) {
      try {
        const info = await stat(filePath);
        const text = await readFile(filePath, "utf8");
        const lines = text.split("\n").filter((line) => line.trim().length > 0);
        const header = JSON.parse(lines[0] ?? "{}") as Partial<SessionEntry>;
        if (header.type !== "session") continue;
        // Legacy dirs can mix projects whose paths encode identically.
        if (header.cwd !== undefined && header.cwd !== cwd) continue;
        let messageCount = 0;
        let firstUserText = "";
        for (const line of lines.slice(1)) {
          try {
            const parsed: unknown = JSON.parse(line);
            if (!isSessionEntry(parsed) || parsed.type !== "message") continue;
            messageCount += 1;
            if (!firstUserText && parsed.message.role === "user") {
              firstUserText = parsed.message.content;
            }
          } catch {
            // skip corrupt line
          }
        }
        infos.push({
          id: String(header.id ?? filePath.split("/").pop() ?? filePath),
          filePath,
          cwd: String(header.cwd ?? cwd),
          timestamp: String(header.timestamp ?? info.mtime.toISOString()),
          messageCount,
          firstUserText,
          mtime: info.mtimeMs,
        });
      } catch {
        // skip unreadable file
      }
    }
    infos.sort((a, b) => b.mtime - a.mtime);
    return infos.slice(0, opts.limit ?? 50).map(({ mtime: _mtime, ...info }) => info);
  }

  /**
   * Resolves a session the way users and the UI refer to it: a full id, a
   * session file path, or a short id prefix such as the one the status bar
   * and `cletus sessions list` print. Ambiguous prefixes are an error rather
   * than a silent pick, and an unmatched reference returns undefined.
   */
  static async find(
    cwd: string,
    reference: string,
    opts: { home?: string } = {},
  ): Promise<SessionManager | undefined> {
    const infos = await SessionManager.list(cwd, {
      ...opts,
      limit: Number.MAX_SAFE_INTEGER,
    });
    const exact = infos.find(
      (info) => info.id === reference || info.filePath === reference,
    );
    if (exact) return SessionManager.open(exact.filePath);
    const matches = infos.filter(
      (info) => info.id.startsWith(reference) || info.filePath.includes(reference),
    );
    if (matches.length > 1) {
      const ids = matches.map((info) => info.id.slice(0, 8)).join(", ");
      throw new ConfigError(`Ambiguous session: ${reference} (matches ${ids})`);
    }
    const found = matches[0];
    return found ? SessionManager.open(found.filePath) : undefined;
  }

  private newId(): string {
    for (;;) {
      const id = randomBytes(4).toString("hex");
      if (!this.ids.has(id)) {
        this.ids.add(id);
        return id;
      }
    }
  }

  private async writeEntry(entry: SessionEntry): Promise<void> {
    if (this.filePath) await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    this.entries.push(entry);
    this.leaf = entry.id;
  }

  async saveAttachment(bytes: Uint8Array, ext: "png" | "jpg"): Promise<ImageAttachment> {
    const dir = this.filePath
      ? join(dirname(this.filePath), `${this.sessionId}.attachments`)
      : join(this.home, "tmp");
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${randomBytes(4).toString("hex")}.${ext}`);
    await writeFile(path, bytes);
    return { mediaType: ext === "png" ? "image/png" : "image/jpeg", path };
  }

  private appendEntry(
    make: (id: string, parentId: string | null) => SessionEntry,
    explicitParent?: string | null,
  ): Promise<SessionEntry> {
    const task = this.appendChain.then(async () => {
      const parentId = explicitParent === undefined ? this.leaf : explicitParent;
      const entry = make(this.newId(), parentId);
      await this.writeEntry(entry);
      return entry;
    });
    this.appendChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  appendMessage(message: AgentMessage, parentId?: string | null): Promise<MessageEntry> {
    return this.appendEntry(
      (id, parent) => ({
        type: "message",
        id,
        parentId: parent,
        timestamp: new Date().toISOString(),
        message,
      }),
      parentId,
    ) as Promise<MessageEntry>;
  }

  appendModelChange(ref: string): Promise<ModelChangeEntry> {
    return this.appendEntry((id, parent) => ({
      type: "model_change",
      id,
      parentId: parent,
      timestamp: new Date().toISOString(),
      ref,
    })) as Promise<ModelChangeEntry>;
  }

  appendCompaction(
    summary: string,
    firstKeptEntryId: string,
    tokensBefore: number,
  ): Promise<CompactionEntry> {
    return this.appendEntry((id, parent) => ({
      type: "compaction",
      id,
      parentId: parent,
      timestamp: new Date().toISOString(),
      summary,
      firstKeptEntryId,
      tokensBefore,
    })) as Promise<CompactionEntry>;
  }

  appendCustom(customType: string, data: JsonValue): Promise<CustomEntry> {
    return this.appendEntry((id, parent) => ({
      type: "custom",
      id,
      parentId: parent,
      timestamp: new Date().toISOString(),
      customType,
      data,
    })) as Promise<CustomEntry>;
  }

  getLeafId(): string | null {
    return this.leaf;
  }

  setLeaf(id: string | null): void {
    this.leaf = id;
  }

  getEntries(): SessionEntry[] {
    return [...this.entries];
  }

  getBranch(leafId: string | null = this.leaf): SessionEntry[] {
    if (!leafId) return [];
    const byId = new Map(this.entries.map((entry) => [entry.id, entry]));
    const indexById = new Map(this.entries.map((entry, idx) => [entry.id, idx]));
    const branch: SessionEntry[] = [];
    let current: string | null = leafId;
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current)) break;
      seen.add(current);
      const entry = byId.get(current);
      if (!entry) {
        process.stderr.write(`Warning: missing parent ${current} in session\n`);
        const child = branch[branch.length - 1];
        const childIdx = child ? indexById.get(child.id) : undefined;
        if (childIdx !== undefined && childIdx > 0) {
          const prev = this.entries[childIdx - 1];
          if (prev && !seen.has(prev.id)) {
            current = prev.id;
            continue;
          }
        }
        break;
      }
      branch.push(entry);
      if (entry.type === "session") break;
      current = entry.parentId;
    }
    return branch.reverse();
  }

  async fork(entryId?: string): Promise<SessionManager> {
    const leaf = entryId ?? this.leaf;
    const branch = this.getBranch(leaf);
    const manager = await SessionManager.create(this.cwd, {
      home: this.home,
      ...(this.filePath ? { parentSession: this.filePath } : {}),
    });
    let parentId: string | null = null;
    const idMap = new Map<string, string>();
    const clones: SessionEntry[] = [];
    for (const entry of branch) {
      if (entry.type === "session") continue;
      const id = manager.newId();
      idMap.set(entry.id, id);
      clones.push({ ...entry, id, parentId } as SessionEntry);
      parentId = id;
    }
    for (const clone of clones) {
      // Compaction entries reference kept messages by id; remap them or the
      // fork projects zero kept messages.
      if (clone.type === "compaction") {
        clone.firstKeptEntryId = idMap.get(clone.firstKeptEntryId) ?? clone.firstKeptEntryId;
      }
      if (manager.filePath) {
        await appendFile(manager.filePath, `${JSON.stringify(clone)}\n`, "utf8");
      }
      manager.entries.push(clone);
      manager.leaf = clone.id;
    }
    return manager;
  }

  dispose(): void {
    // No open handles; appends are awaited by callers.
  }
}