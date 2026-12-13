export type SseEvent = { event?: string; data: string };
export type ParseSseOptions = {
  onChunk?: () => void;
  signal?: AbortSignal;
};

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  options?: ParseSseOptions,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const dispatch = (): SseEvent | undefined => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return undefined;
    }
    const event: SseEvent = { data: dataLines.join("\n") };
    if (eventName !== undefined) event.event = eventName;
    eventName = undefined;
    dataLines = [];
    return event;
  };

  const processLine = (line: string): SseEvent | undefined => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let rest = colon < 0 ? "" : line.slice(colon + 1);
    if (rest.startsWith(" ")) rest = rest.slice(1);
    if (field === "event") eventName = rest;
    else if (field === "data") dataLines.push(rest);
    return undefined;
  };

  const signal = options?.signal;
  const abortError = (): unknown => signal?.reason ?? new DOMException("Aborted", "AbortError");
  const onAbort = (): void => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => undefined);
      throw abortError();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError();
      if (done) break;
      options?.onChunk?.();
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        // SSE allows LF, CRLF, and lone CR as line terminators.
        const match = /\r\n|\n|\r/.exec(buffer);
        if (!match) break;
        // Retain a trailing CR until the next chunk arrives so a CRLF split
        // across chunks is not misparsed as a lone CR followed by a blank line.
        if (match[0] === "\r" && match.index === buffer.length - 1) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const event = processLine(line);
        if (event) yield event;
      }
    }
    buffer += decoder.decode();
    for (;;) {
      const match = /\r\n|\n|\r/.exec(buffer);
      if (!match) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = processLine(line);
      if (event) yield event;
    }
    if (buffer.length > 0) {
      const event = processLine(buffer);
      if (event) yield event;
    }
    const event = dispatch();
    if (event) yield event;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Cancel releases the lock and frees the socket when the consumer stops
    // early (e.g. [DONE]); a no-op once the body is fully read.
    await reader.cancel().catch(() => undefined);
  }
}
