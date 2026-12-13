export type ParsedToolArgs = {
  arguments: Record<string, unknown>;
  parseError?: string;
};

/**
 * Parse raw tool-call JSON arguments into a plain object.
 * Rejects invalid JSON, arrays, null, and JSON primitives by returning
 * `{ arguments: {}, parseError }` instead of silently coercing them.
 */
export function parseToolArguments(
  raw: string,
  fallback?: Record<string, unknown>,
): ParsedToolArgs {
  if (raw.length === 0) {
    return { arguments: fallback ?? {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      const kind = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
      return {
        arguments: {},
        parseError: `Tool call arguments must be a JSON object, got ${kind}`,
      };
    }
    return { arguments: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      arguments: {},
      parseError: `Invalid tool call JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
