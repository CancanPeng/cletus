import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolContentText } from "@cletus/ai";
import {
  filterSources,
  parseQueryConstraints,
  searchWeb,
  type SearchProvider,
} from "../src/web/search/index.js";
import { parseDuckDuckGoHtml } from "../src/web/search/providers/duckduckgo.js";
import { callMcpTool } from "../src/web/search/providers/mcp.js";
import { parseParallelText } from "../src/web/search/providers/parallel.js";
import { parseExaText } from "../src/web/search/providers/exa.js";
import { parseFirecrawl } from "../src/web/search/providers/firecrawl.js";
import { searxngProvider } from "../src/web/search/providers/searxng.js";
import { createWebSearchTool } from "../src/tools/web-search.js";
import { createCoreTools } from "../src/tools/index.js";
import { PermissionPolicy } from "../src/permissions/policy.js";

const servers: Server[] = [];
const originalSearxng = process.env["SEARXNG_ENDPOINT"];

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalSearxng === undefined) delete process.env["SEARXNG_ENDPOINT"];
  else process.env["SEARXNG_ENDPOINT"] = originalSearxng;
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

function startHttpServer(
  handler: RequestListener,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === "object" && address ? address.port : 0,
      });
    });
  });
}

const config = { enabled: true, order: ["a", "b"], timeoutSeconds: 5 };

describe("web search", () => {
  it("parses DuckDuckGo HTML results and redirects", () => {
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Example &amp; A</a>
      <a class="result__snippet">Snippet <b>one</b></a>
      <a class="result__a" href="https://example.org/b">Example B</a>
      <div class="result__snippet">Snippet two</div>
    `;
    expect(parseDuckDuckGoHtml(html, 10)).toEqual([
      {
        title: "Example & A",
        url: "https://example.com/a",
        snippet: "Snippet one",
      },
      { title: "Example B", url: "https://example.org/b", snippet: "Snippet two" },
    ]);
  });

  it("parses keyless provider results", () => {
    expect(
      parseParallelText(
        JSON.stringify({
          search_id: "search_1",
          results: [
            {
              title: "Parallel result",
              url: "https://example.com/p",
              excerpts: ["Parallel snippet"],
            },
          ],
        }),
        5,
      ),
    ).toEqual([
      {
        title: "Parallel result",
        url: "https://example.com/p",
        snippet: "Parallel snippet",
      },
    ]);
    expect(
      parseExaText(
        "Title: Exa result\nURL: https://example.com/e\nPublished: N/A\nHighlights:\nExa snippet\n---\n",
        5,
      ),
    ).toEqual([
      { title: "Exa result", url: "https://example.com/e", snippet: "Exa snippet" },
    ]);
    expect(
      parseFirecrawl(
        {
          success: true,
          data: {
            web: [
              {
                title: "Firecrawl result",
                url: "https://example.com/f",
                description: "Firecrawl snippet",
              },
            ],
          },
        },
        5,
      ),
    ).toEqual([
      {
        title: "Firecrawl result",
        url: "https://example.com/f",
        snippet: "Firecrawl snippet",
      },
    ]);
  });

  it("falls back to the next provider", async () => {
    const failing: SearchProvider = {
      id: "a",
      label: "A",
      isAvailable: () => true,
      search: async () => {
        throw new Error("boom");
      },
    };
    const working: SearchProvider = {
      id: "b",
      label: "B",
      isAvailable: () => true,
      search: async () => ({
        provider: "b",
        sources: [{ title: "B", url: "https://example.com/b" }],
      }),
    };
    const response = await searchWeb(
      { query: "hello", limit: 5 },
      [failing, working],
      config,
    );
    expect(response.provider).toBe("b");
  });

  it("applies site and filetype constraints", () => {
    const constraints = parseQueryConstraints(
      "rust site:docs.rs filetype:html -site:example.com",
    );
    expect(constraints).toEqual({
      includeSites: ["docs.rs"],
      excludeSites: ["example.com"],
      includeFileTypes: ["html"],
    });
    expect(
      filterSources(
        [
          { title: "ok", url: "https://docs.rs/foo.html" },
          { title: "wrong host", url: "https://example.org/foo.html" },
          { title: "wrong type", url: "https://docs.rs/foo.pdf" },
        ],
        constraints,
      ).map((source) => source.title),
    ).toEqual(["ok"]);
  });

  it("registers the web_search tool", async () => {
    const policy = new PermissionPolicy({
      cwd: process.cwd(),
      readOnlyRoots: [],
      allowWrite: [],
      yolo: true,
      interactive: false,
    });
    const base = {
      provider: "openai" as const,
      id: "fake",
      baseUrl: "http://localhost",
      contextWindow: 1000,
      maxOutputTokens: 100,
    };
    const client = createCoreTools({
      cwd: process.cwd(),
      policy,
      home: process.cwd(),
      model: base,
      sessionId: "1",
      webSearch: config,
    });
    expect(client.some((tool) => tool.name === "web_search")).toBe(true);
  });

  it("returns a formatted tool result", async () => {
    const provider: SearchProvider = {
      id: "fake",
      label: "Fake",
      isAvailable: () => true,
      search: async () => ({
        provider: "fake",
        answer: "Answer",
        sources: [{ title: "Source", url: "https://example.com", snippet: "Text" }],
      }),
    };
    const tool = createWebSearchTool({ config, providers: [provider] });
    const result = await tool.execute(
      { query: "q" },
      {
        cwd: process.cwd(),
        toolCallId: "1",
        signal: new AbortController().signal,
        onUpdate: () => undefined,
      },
    );
    expect(result.isError).toBeFalsy();
    expect(toolContentText(result.content)).toContain("Answer");
    expect(toolContentText(result.content)).toContain("https://example.com");
  });

  it("handles uppercase SITE:/-SITE:, strips www. on site tokens, and matches filetype on pathname boundary", () => {
    const constraints = parseQueryConstraints(
      "report SITE:www.Example.com -SITE:www.blocked.example.com FILETYPE:PDF",
    );
    expect(constraints).toEqual({
      includeSites: ["example.com"],
      excludeSites: ["blocked.example.com"],
      includeFileTypes: ["pdf"],
    });
    const matched = filterSources(
      [
        { title: "exact-pdf", url: "https://example.com/docs/annual.pdf" },
        { title: "upper-pdf-query", url: "https://www.example.com/docs/REPORT.PDF?v=2#page=3" },
        { title: "excluded-sub", url: "https://blocked.example.com/docs/annual.pdf" },
        { title: "host-contains-pdf", url: "https://pdf.example.com/article" },
        { title: "query-contains-pdf", url: "https://example.com/view?file=doc.pdf" },
        { title: "suffix-mismatch-bak", url: "https://example.com/docs/annual.pdf.bak" },
        { title: "suffix-mismatch-ext", url: "https://example.com/docs/annual.pdfx" },
        { title: "dir-segment-pdf", url: "https://example.com/archive.pdf/index" },
      ],
      constraints,
    );
    expect(matched.map((s) => s.title)).toEqual(["exact-pdf", "upper-pdf-query"]);
  });

  it("validates DuckDuckGo uddg redirect URLs and drops non-http(s) protocols", () => {
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fvalid.example%2Fok">Valid HTTPS</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2Fvalid.example%2Fplain">Valid HTTP</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">JS Inject</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=httpfoo%3Aevil">HttpFoo Scheme</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=file%3A%2F%2F%2Fetc%2Fpasswd">File Scheme</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=">Empty Redirect</a>
      <a class="result__a" href="javascript:alert(2)">Direct JS</a>
    `;
    expect(parseDuckDuckGoHtml(html, 10)).toEqual([
      { title: "Valid HTTPS", url: "https://valid.example/ok" },
      { title: "Valid HTTP", url: "http://valid.example/plain" },
    ]);
  });

  it("rejects non-http(s) SEARXNG_ENDPOINT protocols and malformed URLs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const invalid of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ftp://search.example.com",
      "not-a-valid-url",
    ]) {
      process.env["SEARXNG_ENDPOINT"] = invalid;
      expect(searxngProvider.isAvailable(), `expected ${invalid} unavailable`).toBe(false);
      await expect(
        searxngProvider.search({ query: "hello", limit: 5 }),
      ).rejects.toThrow(/SEARXNG_ENDPOINT/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env["SEARXNG_ENDPOINT"] = "https://search.example.com/";
    expect(searxngProvider.isAvailable()).toBe(true);
  });

  it("aborts MCP search calls promptly on pre-abort, connect timeout, and callTool abort", async () => {
    // 1. Pre-aborted signal rejects immediately without connecting
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      callMcpTool("http://127.0.0.1:1/mcp", "web_search", {}, preAborted.signal),
    ).rejects.toThrow();

    // 2. Hanging connect honors AbortSignal.timeout
    const hangConnect = await startHttpServer((_req, _res) => {
      // Never respond
    });
    const connectStart = Date.now();
    await expect(
      callMcpTool(
        `http://127.0.0.1:${hangConnect.port}/mcp`,
        "web_search",
        { query: "test" },
        AbortSignal.timeout(100),
      ),
    ).rejects.toThrow();
    expect(Date.now() - connectStart).toBeLessThan(2000);

    // 3. Hanging tools/call honors controller.abort()
    let sawToolCall = false;
    const controller = new AbortController();
    const hangTool = await startHttpServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method?: string;
        };
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-mcp", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "tools/call") {
          sawToolCall = true;
          setTimeout(() => controller.abort(), 50);
          // Hold open without responding
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const callStart = Date.now();
    await expect(
      callMcpTool(
        `http://127.0.0.1:${hangTool.port}/mcp`,
        "web_search",
        { query: "test" },
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(sawToolCall).toBe(true);
    expect(Date.now() - callStart).toBeLessThan(2000);
  });
});
