import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function callMcpTool(
  url: string,
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Aborted", "AbortError");
  }
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    ...(signal ? { requestInit: { signal } } : {}),
  });
  const client = new Client(
    { name: "cletus", version: "0.2.0" },
    { capabilities: {} },
  );
  const onAbort = (): void => {
    void client.close().catch(() => {});
    void transport.close().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const requestOptions = signal ? { signal } : undefined;
  try {
    await client.connect(transport, requestOptions);
    const result = await client.callTool(
      { name: tool, arguments: args },
      undefined,
      requestOptions,
    );
    if (result.isError === true) {
      throw new Error(`MCP search tool ${tool} returned an error`);
    }
    const parts: string[] = [];
    if (Array.isArray(result.content)) {
      for (const block of result.content) {
        if (
          block &&
          typeof block === "object" &&
          "type" in block &&
          block.type === "text" &&
          "text" in block &&
          typeof block.text === "string"
        ) {
          parts.push(block.text);
        }
      }
    }
    return parts.join("\n");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await client.close().catch(() => undefined);
  }
}
