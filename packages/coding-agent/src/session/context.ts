import type { ToolCallContent } from "@cletus/ai";
import type { AgentMessage } from "@cletus/agent";
import type { SessionEntry } from "./types.js";
import type { SessionManager } from "./manager.js";

const INTERRUPTED_TOOL_RESULT_TEXT =
  "Tool call did not complete (interrupted or crashed before result was recorded)";

function repairToolCallPairs(messages: AgentMessage[]): AgentMessage[] {
  const repaired: AgentMessage[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;
    if (message.role === "toolResult") {
      // Orphaned toolResult with no immediately preceding assistant toolCall turn.
      index += 1;
      continue;
    }
    repaired.push(message);
    if (message.role === "assistant") {
      const toolCalls = message.content.filter(
        (block): block is ToolCallContent => block.type === "toolCall",
      );
      if (toolCalls.length > 0) {
        const expectedIds = new Set(toolCalls.map((call) => call.id));
        const answeredIds = new Set<string>();
        let scan = index + 1;
        while (scan < messages.length && messages[scan]?.role === "toolResult") {
          const result = messages[scan]!;
          if (
            result.role === "toolResult" &&
            expectedIds.has(result.toolCallId) &&
            !answeredIds.has(result.toolCallId)
          ) {
            answeredIds.add(result.toolCallId);
            repaired.push(result);
          }
          scan += 1;
        }
        for (const call of toolCalls) {
          if (!answeredIds.has(call.id)) {
            answeredIds.add(call.id);
            repaired.push({
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
              isError: true,
              timestamp: message.timestamp,
            });
          }
        }
        index = scan;
        continue;
      }
    }
    index += 1;
  }
  return repaired;
}

export function buildProjection(
  manager: SessionManager,
  leafId?: string | null,
): { messages: AgentMessage[]; compaction: SessionEntry | null } {
  const branch = manager.getBranch(leafId);
  let lastCompaction: SessionEntry | null = null;
  let compactionIndex = -1;
  for (let index = 0; index < branch.length; index += 1) {
    const entry = branch[index];
    if (entry?.type === "compaction") {
      lastCompaction = entry;
      compactionIndex = index;
    }
  }

  const messages: AgentMessage[] = [];
  const project = (entry: SessionEntry): void => {
    if (entry.type === "message") {
      messages.push(entry.message);
    } else if (entry.type === "custom") {
      let content = "";
      if (
        entry.data &&
        typeof entry.data === "object" &&
        !Array.isArray(entry.data) &&
        "message" in entry.data &&
        typeof entry.data.message === "string"
      ) {
        content = entry.data.message;
      }
      messages.push({
        role: "custom",
        customType: entry.customType,
        content,
        display: true,
        timestamp: Date.parse(entry.timestamp) || Date.now(),
      });
    }
  };

  if (lastCompaction && lastCompaction.type === "compaction") {
    messages.push({
      role: "user",
      content: `Previous conversation summary:\n${lastCompaction.summary}`,
      timestamp: Date.now(),
    });
    const keptIndex = branch.findIndex(
      (entry) => entry.id === lastCompaction.firstKeptEntryId,
    );
    const start = keptIndex >= 0 ? keptIndex : compactionIndex + 1;
    for (let index = start; index < branch.length; index += 1) {
      const entry = branch[index];
      if (entry && entry.id !== lastCompaction.id) project(entry);
    }
  } else {
    for (const entry of branch) project(entry);
  }

  return { messages: repairToolCallPairs(messages), compaction: lastCompaction };
}