import { basename } from "node:path";
import {
  estimateContextTokens,
  estimateMessageTokens,
  estimateTokens,
  toolContentText,
  type AssistantContent,
  type AssistantMessage,
  type Model,
  type StreamFn,
} from "@cletus/ai";
import type { SessionManager } from "./manager.js";
import type { CompactionEntry, SessionEntry } from "./types.js";

export type CompactionConfig = { reserveTokens: number; keepRecentTokens: number };
export type CompactionResult = {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
};

export const COMPACTION_SYSTEM_PROMPT = `You are summarizing a coding-agent conversation so work can continue with limited context.
Preserve: the user's goals and constraints, decisions made, files created or modified (with paths), commands run and their results, unresolved errors, and next steps.
Omit chit-chat and redundant detail. Output Markdown under these headings:
## Goal
## Decisions
## Files
## Commands
## Errors
## Next steps`;

export function shouldCompact(
  tokens: number,
  model: Model,
  cfg: CompactionConfig,
): boolean {
  const reserve =
    model.contextWindow < 32768
      ? Math.min(cfg.reserveTokens, Math.floor(model.contextWindow / 4))
      : cfg.reserveTokens;
  return tokens > model.contextWindow - reserve;
}

function findCompactionWindow(branch: SessionEntry[]): {
  previousCompaction: CompactionEntry | null;
  previousCompactionIndex: number;
  previousFirstKeptIndex: number;
} {
  let previousCompaction: CompactionEntry | null = null;
  let previousCompactionIndex = -1;
  for (let index = 0; index < branch.length; index += 1) {
    const entry = branch[index];
    if (entry?.type === "compaction") {
      previousCompaction = entry;
      previousCompactionIndex = index;
    }
  }
  if (!previousCompaction) {
    return {
      previousCompaction: null,
      previousCompactionIndex: -1,
      previousFirstKeptIndex: 0,
    };
  }
  const keptIndex = branch.findIndex(
    (entry) => entry.id === previousCompaction.firstKeptEntryId,
  );
  const previousFirstKeptIndex = keptIndex >= 0 ? keptIndex : previousCompactionIndex + 1;
  return { previousCompaction, previousCompactionIndex, previousFirstKeptIndex };
}

function hasCompactableMessage(entries: SessionEntry[], end: number): boolean {
  for (let index = 0; index < end; index += 1) {
    const entry = entries[index];
    if (
      entry?.type === "message" &&
      (entry.message.role === "user" ||
        entry.message.role === "assistant" ||
        entry.message.role === "toolResult")
    ) {
      return true;
    }
  }
  return false;
}

export function selectCut(
  branch: SessionEntry[],
  keepRecentTokens: number,
  opts: { force?: boolean } = {},
): number {
  const { previousFirstKeptIndex } = findCompactionWindow(branch);
  const active = branch.slice(previousFirstKeptIndex);
  if (active.length === 0) return -1;
  const last = active[active.length - 1];
  let upper = active.length;
  if (last?.type === "message" && last.message.role === "user") upper -= 1;
  if (upper <= 0) return -1;

  // A forced (manual) compaction below the keep-recent window still shrinks
  // the context: keep only the final user/assistant exchange (a trailing
  // unanswered user message rides along) and summarize everything before it.
  // Larger branches fall through to the normal keep-recent accounting.
  if (opts.force && tokensOf(active.slice(0, upper)) < keepRecentTokens) {
    let anchor = upper - 1;
    while (anchor > 0) {
      const entry = active[anchor];
      if (
        entry?.type === "message" &&
        (entry.message.role === "user" || entry.message.role === "assistant")
      ) {
        break;
      }
      anchor -= 1;
    }
    const anchorEntry = active[anchor];
    let exchange = -1;
    if (anchorEntry?.type === "message" && anchorEntry.message.role === "user") {
      exchange = anchor;
    } else if (anchorEntry?.type === "message" && anchorEntry.message.role === "assistant") {
      for (let index = anchor - 1; index >= 0; index -= 1) {
        const entry = active[index];
        if (entry?.type === "message" && entry.message.role === "user") {
          exchange = index;
          break;
        }
      }
    }
    // The exchange starts at a user message, so the boundary is safe: every
    // tool call at or after it has its results later in the branch.
    if (
      exchange > 0 &&
      hasCompactableMessage(active, exchange) &&
      tokensOf(active.slice(exchange, upper)) < keepRecentTokens
    ) {
      return previousFirstKeptIndex + exchange;
    }
  }

  let tokens = 0;
  for (let index = upper - 1; index >= 0; index -= 1) {
    const entry = active[index];
    if (entry?.type === "message" && entry.message.role !== "custom") {
      tokens += estimateMessageTokens(entry.message);
    }
    if (tokens >= keepRecentTokens) {
      let cut = index;
      while (cut > 0) {
        const entry = active[cut];
        if (
          entry?.type === "message" &&
          (entry.message.role === "user" || entry.message.role === "assistant")
        ) {
          // Never keep an assistant message without all of its tool results:
          // providers reject a tool_use that has no matching tool_result.
          if (entry.message.role === "assistant") {
            const callIds = new Set(
              entry.message.content
                .filter((block) => block.type === "toolCall")
                .map((block) => block.id),
            );
            if (callIds.size > 0) {
              const answered = new Set<string>();
              for (let scan = cut + 1; scan < active.length; scan += 1) {
                const next = active[scan];
                if (next?.type === "message" && next.message.role === "toolResult") {
                  answered.add(next.message.toolCallId);
                }
              }
              if (![...callIds].every((id) => answered.has(id))) {
                cut -= 1;
                continue;
              }
            }
          }
          if (hasCompactableMessage(active, cut)) {
            return previousFirstKeptIndex + cut;
          }
          return -1;
        }
        cut -= 1;
      }
      return -1;
    }
  }
  return -1;
}

const TRUNCATION_MARKER = "\n[... truncated to fit context window ...]\n";

function truncateToTokenBudget(text: string, maxTokens: number, keepTail = false): string {
  if (maxTokens <= 0 || !text) return "";
  if (estimateTokens(text) <= maxTokens) return text;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = keepTail ? text.slice(text.length - mid) : text.slice(0, mid);
    if (estimateTokens(slice) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let len = lo;
  if (keepTail) {
    if (len > 0) {
      const code = text.charCodeAt(text.length - len);
      if (code >= 0xdc00 && code <= 0xdfff) len -= 1;
    }
    return text.slice(text.length - len);
  }
  if (len > 0) {
    const code = text.charCodeAt(len - 1);
    if (code >= 0xd800 && code <= 0xdbff) len -= 1;
  }
  return text.slice(0, len);
}

function buildSummarizerInput(params: {
  previousSummary: string | undefined;
  messageParts: string[];
  instructions: string | undefined;
  model: Model;
  maxOutput: number;
}): string {
  const summarySection = params.previousSummary
    ? `Previous summary:\n${params.previousSummary}\n\n`
    : "";
  const focusSection = params.instructions ? `Focus:\n${params.instructions}\n` : "";
  const fullInput = `${summarySection}${params.messageParts.join("")}${focusSection}`;

  const baseOverhead = estimateContextTokens({
    systemPrompt: COMPACTION_SYSTEM_PROMPT,
    messages: [{ role: "user", content: "", timestamp: 0 }],
    tools: [],
  });
  const inputBudget = Math.max(1, params.model.contextWindow - params.maxOutput - baseOverhead);
  if (estimateTokens(fullInput) <= inputBudget) {
    return fullInput;
  }

  const markerTokens = estimateTokens(TRUNCATION_MARKER);
  const cappedFocus = focusSection
    ? truncateToTokenBudget(focusSection, Math.max(16, Math.floor(inputBudget / 4)))
    : "";
  const focusTokens = estimateTokens(cappedFocus);

  const summaryBudget = Math.max(0, Math.floor((inputBudget - focusTokens) / 2));
  const cappedSummary = summarySection
    ? estimateTokens(summarySection) <= summaryBudget
      ? summarySection
      : `${truncateToTokenBudget(summarySection, Math.max(0, summaryBudget - markerTokens))}${TRUNCATION_MARKER}`
    : "";
  const summaryTokens = estimateTokens(cappedSummary);

  const messagesBudget = Math.max(0, inputBudget - summaryTokens - focusTokens);
  let messagesText = "";
  if (messagesBudget > 0 && params.messageParts.length > 0) {
    const perPartLimit = Math.max(
      32,
      Math.floor(messagesBudget / Math.min(params.messageParts.length, 4)),
    );
    const normalizedParts = params.messageParts.map((part) => {
      if (estimateTokens(part) <= perPartLimit) return part;
      const bodyBudget = Math.max(0, perPartLimit - markerTokens);
      return `${truncateToTokenBudget(part, bodyBudget)}${TRUNCATION_MARKER}`;
    });
    const candidate = normalizedParts.join("");
    if (estimateTokens(candidate) <= messagesBudget) {
      messagesText = candidate;
    } else {
      const kept: string[] = [];
      let used = markerTokens;
      for (let index = normalizedParts.length - 1; index >= 0; index -= 1) {
        const part = normalizedParts[index]!;
        const partTokens = estimateTokens(part);
        if (used + partTokens <= messagesBudget) {
          kept.push(part);
          used += partTokens;
        } else {
          break;
        }
      }
      if (kept.length > 0) {
        kept.reverse();
        messagesText = `${TRUNCATION_MARKER}${kept.join("")}`;
      } else {
        const latest = params.messageParts[params.messageParts.length - 1]!;
        const tailBudget = Math.max(0, messagesBudget - markerTokens);
        messagesText =
          tailBudget > 0
            ? `${TRUNCATION_MARKER}${truncateToTokenBudget(latest, tailBudget, true)}`
            : truncateToTokenBudget(latest, messagesBudget, true);
      }
    }
  }

  let assembled = `${cappedSummary}${messagesText}${cappedFocus}`;
  if (estimateTokens(assembled) > inputBudget) {
    const remainingForMessages = Math.max(0, inputBudget - summaryTokens - focusTokens);
    const trimmedMessages =
      remainingForMessages > 0
        ? truncateToTokenBudget(messagesText, remainingForMessages, true)
        : "";
    assembled = `${cappedSummary}${trimmedMessages}${cappedFocus}`;
    if (estimateTokens(assembled) > inputBudget) {
      assembled = truncateToTokenBudget(assembled, inputBudget);
    }
  }
  return assembled;
}

function serializeMessage(entry: SessionEntry): string {
  if (entry.type !== "message") return "";
  const message = entry.message;
  if (message.role === "user") {
    const images = message.images
      ?.map((image) => `[attached image: ${basename(image.path)}]`)
      .join("\n");
    return `## User\n${message.content}${images ? `\n${images}` : ""}\n`;
  }
  if (message.role === "assistant") {
    const parts: string[] = [];
    for (const block of message.content as ReadonlyArray<
      AssistantContent | { type: "redacted_thinking"; data: string }
    >) {
      if (block.type === "text") {
        parts.push(block.text);
      } else if (block.type === "thinking") {
        parts.push(`[thinking] ${block.thinking}`);
      } else if (block.type === "toolCall") {
        parts.push(`[tool ${block.name}] ${JSON.stringify(block.arguments)}`);
      } else if (block.type === "redacted_thinking") {
        // Opaque provider token; omit from compaction summary text.
      }
    }
    return `## Assistant\n${parts.join("\n")}\n`;
  }
  if (message.role === "toolResult") {
    return `## Tool result (${message.toolName})\n${toolContentText(message.content)}\n`;
  }
  return "";
}

function tokensOf(branch: SessionEntry[]): number {
  let total = 0;
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role !== "custom") {
      total += estimateMessageTokens(entry.message);
    }
  }
  return total;
}

export async function compact(
  manager: SessionManager,
  model: Model,
  streamFn: StreamFn,
  opts: {
    keepRecentTokens: number;
    reserveTokens?: number;
    instructions?: string;
    signal?: AbortSignal;
    force?: boolean;
    apiKey?: string;
  },
): Promise<CompactionResult | { skipped: true }> {
  const branch = manager.getBranch();
  const { previousCompaction, previousFirstKeptIndex } = findCompactionWindow(branch);
  const activeBranch = branch.slice(previousFirstKeptIndex);
  const summaryTokens = previousCompaction
    ? estimateMessageTokens({
        role: "user",
        content: `Previous conversation summary:\n${previousCompaction.summary}`,
        timestamp: 0,
      })
    : 0;
  const tokensBefore = summaryTokens + tokensOf(activeBranch);
  if (!opts.force) {
    const cfg: CompactionConfig = {
      reserveTokens: opts.reserveTokens ?? 16384,
      keepRecentTokens: opts.keepRecentTokens,
    };
    if (!shouldCompact(tokensBefore, model, cfg)) return { skipped: true };
  }

  const cut = selectCut(branch, opts.keepRecentTokens, { force: opts.force === true });
  if (cut <= previousFirstKeptIndex) return { skipped: true };

  const messageParts: string[] = [];
  for (let index = previousFirstKeptIndex; index < cut; index += 1) {
    const serialized = serializeMessage(branch[index] as SessionEntry);
    if (serialized) messageParts.push(serialized);
  }
  if (messageParts.length === 0) return { skipped: true };

  const maxOutput = Math.min(
    4096,
    model.maxOutputTokens,
    Math.max(1, Math.floor(model.contextWindow / 4)),
  );
  const input = buildSummarizerInput({
    previousSummary: previousCompaction?.summary,
    messageParts,
    instructions: opts.instructions,
    model,
    maxOutput,
  });
  if (!input.trim()) return { skipped: true };

  const stream = streamFn(
    model,
    {
      systemPrompt: COMPACTION_SYSTEM_PROMPT,
      messages: [{ role: "user", content: input, timestamp: Date.now() }],
      tools: [],
    },
    {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      maxTokens: maxOutput,
    },
  );

  let summary = "";
  for await (const event of stream) {
    if (event.type === "text_delta") summary += event.delta;
    else if (event.type === "done") {
      const message: AssistantMessage = event.message;
      const text = message.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
      if (text) summary = text;
    } else if (event.type === "error") {
      throw new Error(event.error);
    }
  }
  summary = summary.trim();
  if (!summary) throw new Error("Compaction failed: empty summary");

  await manager.appendCompaction(summary, (branch[cut] as SessionEntry).id, tokensBefore);
  return {
    summary,
    firstKeptEntryId: (branch[cut] as SessionEntry).id,
    tokensBefore,
  };
}