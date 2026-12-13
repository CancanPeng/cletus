export type TruncationResult = { text: string; truncated: boolean; omittedLines: number };

function utf8CharBytes(str: string, index: number): { bytes: number; units: number } {
  const code = str.charCodeAt(index);
  if (code <= 0x7f) return { bytes: 1, units: 1 };
  if (code <= 0x7ff) return { bytes: 2, units: 1 };
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < str.length) {
    const next = str.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      return { bytes: 4, units: 2 };
    }
  }
  return { bytes: 3, units: 1 };
}

function sliceUtf8Head(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let index = 0;
  while (index < str.length) {
    const { bytes: charBytes, units } = utf8CharBytes(str, index);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += units;
  }
  return str.slice(0, index);
}

function sliceUtf8Tail(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let index = str.length;
  while (index > 0) {
    let start = index - 1;
    let charBytes: number;
    const code = str.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
      const prev = str.charCodeAt(start - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        start -= 1;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index = start;
  }
  return str.slice(index);
}

function truncate(
  text: string,
  maxLines: number,
  maxBytes: number,
  fromEnd: boolean,
): TruncationResult {
  const lines = text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  const source = fromEnd ? [...lines].reverse() : lines;
  for (const line of source) {
    const size = Buffer.byteLength(line) + (kept.length > 0 ? 1 : 0);
    if (kept.length >= maxLines || bytes + size > maxBytes) break;
    kept.push(line);
    bytes += size;
  }
  if (kept.length === 0 && maxLines > 0 && source.length > 0) {
    const line = source[0] ?? "";
    const sliced = fromEnd
      ? sliceUtf8Tail(line, maxBytes)
      : sliceUtf8Head(line, maxBytes);
    const omittedBytes = Buffer.byteLength(line) - Buffer.byteLength(sliced);
    const otherLines = lines.length - 1;
    const notice =
      otherLines > 0
        ? `[truncated: ${otherLines} lines omitted and ${omittedBytes} bytes of line truncated]`
        : `[truncated: ${omittedBytes} bytes omitted]`;
    return {
      text: fromEnd ? `${notice}\n${sliced}` : `${sliced}\n${notice}`,
      truncated: true,
      omittedLines: otherLines,
    };
  }
  const omitted = lines.length - kept.length;
  if (omitted <= 0) return { text, truncated: false, omittedLines: 0 };
  if (fromEnd) {
    return {
      text: `[truncated: ${omitted} lines omitted]\n${kept.reverse().join("\n")}`,
      truncated: true,
      omittedLines: omitted,
    };
  }
  return {
    text: `${kept.join("\n")}\n[truncated: ${omitted} lines omitted]`,
    truncated: true,
    omittedLines: omitted,
  };
}

export function truncateHead(
  text: string,
  maxLines = 2000,
  maxBytes = 50_000,
): TruncationResult {
  return truncate(text, maxLines, maxBytes, false);
}

export function truncateTail(
  text: string,
  maxLines = 2000,
  maxBytes = 50_000,
): TruncationResult {
  return truncate(text, maxLines, maxBytes, true);
}
