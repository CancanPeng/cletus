import {
  createServer,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server,
} from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolContentText } from "@cletus/ai";
import { createCurlTool } from "../src/tools/curl.js";

const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

function startServer(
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

function makeCtx(signal = new AbortController().signal) {
  return {
    cwd: process.cwd(),
    toolCallId: "curl",
    signal,
    onUpdate: () => undefined,
  };
}

describe("curl tool", () => {
  it("fetches URLs concurrently", async () => {
    const { port } = await startServer((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`body:${req.url}`);
      }, 200);
    });
    const tool = createCurlTool({ allowPrivateNetworks: true });
    const started = Date.now();
    const result = await tool.execute(
      {
        urls: [
          `http://127.0.0.1:${port}/a`,
          `http://127.0.0.1:${port}/b`,
          `http://127.0.0.1:${port}/c`,
        ],
      },
      makeCtx(),
    );
    const elapsed = Date.now() - started;
    expect(result.isError).toBeFalsy();
    const text = toolContentText(result.content) ?? "";
    expect(text).toContain("body:/a");
    expect(text).toContain("body:/b");
    expect(text).toContain("body:/c");
    expect(elapsed).toBeLessThan(550);
  });

  it("rejects non-http URLs", async () => {
    const tool = createCurlTool();
    const result = await tool.execute({ urls: ["file:///etc/passwd"] }, makeCtx());
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toContain("Unsupported URL protocol");
  });

  it("reports the full HTTP status and resists marker spoofing", async () => {
    const { port } = await startServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n__CLETUS_STATUS__200");
    });
    const tool = createCurlTool({ allowPrivateNetworks: true });
    const result = await tool.execute(
      { urls: [`http://127.0.0.1:${port}/missing`] },
      makeCtx(),
    );
    const text = toolContentText(result.content) ?? "";
    expect(text).toContain("HTTP 404");
    expect(text).toContain("__CLETUS_STATUS__200");
    const details = result.details as { results: Array<{ status?: number }> };
    expect(details.results[0]?.status).toBe(404);
  });

  it("validates header keys against RFC 7230 tokens and rejects CRLF/NUL values", async () => {
    const tool = createCurlTool();
    const invalidHeaders: Array<Record<string, string>> = [
      { "@/etc/passwd": "value" },
      { "Bad Header": "value" },
      { "Bad:Header": "value" },
      { "": "value" },
      { "X-Test\r\nInjected": "value" },
      { X: "a\r\nInjected: b" },
      { X: "a\nb" },
      { X: "a\0b" },
    ];
    for (const headers of invalidHeaders) {
      const result = await tool.execute(
        { urls: ["https://example.com"], headers },
        makeCtx(),
      );
      expect(result.isError).toBe(true);
      expect(toolContentText(result.content)).toContain("Invalid header");
    }
  });

  it("allows legitimate @-prefixed header values such as X-Handle: @user", async () => {
    let receivedHeaders: IncomingHttpHeaders = {};
    const { port } = await startServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    const tool = createCurlTool({ allowPrivateNetworks: true });
    const result = await tool.execute(
      {
        urls: [`http://127.0.0.1:${port}/profile`],
        headers: { "X-Handle": "@user" },
      },
      makeCtx(),
    );
    expect(result.isError).toBeFalsy();
    expect(receivedHeaders["x-handle"]).toBe("@user");
  });

  it("blocks private, loopback, link-local, CGNAT, and IPv4-mapped IPv6 targets by default", async () => {
    const tool = createCurlTool();
    const blockedUrls = [
      "http://127.0.0.1/secret",
      "http://localhost/secret",
      "http://sub.localhost/secret",
      "http://[::1]/secret",
      "http://0.0.0.0/secret",
      "http://[::]/secret",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/internal",
      "http://192.168.1.1/internal",
      "http://100.64.0.1/internal",
      "http://[fe80::1]/internal",
      "http://[fc00::1]/internal",
      "http://[fd12::1]/internal",
      "http://[::ffff:127.0.0.1]/internal",
      "http://[::ffff:169.254.169.254]/internal",
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const url of blockedUrls) {
      const result = await tool.execute({ urls: [url] }, makeCtx());
      expect(result.isError, `expected ${url} to be blocked`).toBe(true);
      expect(toolContentText(result.content)).toMatch(/Blocked request/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks SSRF redirects to private/metadata IPs on subsequent hops", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
    const tool = createCurlTool();
    const result = await tool.execute(
      { urls: ["http://93.184.216.34/start"] },
      makeCtx(),
    );
    expect(result.isError).toBe(true);
    expect(toolContentText(result.content)).toMatch(/Blocked request/i);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("strips custom headers on cross-origin redirects and preserves them same-origin", async () => {
    let destHeaders: IncomingHttpHeaders = {};
    const dest = await startServer((req, res) => {
      destHeaders = req.headers;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("dest-ok");
    });

    let sameOriginHeaders: IncomingHttpHeaders = {};
    const origin = await startServer((req, res) => {
      if (req.url === "/cross") {
        res.writeHead(302, { location: `http://127.0.0.1:${dest.port}/final` });
        res.end();
        return;
      }
      if (req.url === "/same-start") {
        res.writeHead(302, { location: "/same-end" });
        res.end();
        return;
      }
      sameOriginHeaders = req.headers;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("same-ok");
    });

    const tool = createCurlTool({ allowPrivateNetworks: true });
    const headers = {
      Authorization: "Bearer super-secret",
      "X-Api-Key": "top-secret",
      Cookie: "session=abc",
    };

    const crossResult = await tool.execute(
      { urls: [`http://127.0.0.1:${origin.port}/cross`], headers },
      makeCtx(),
    );
    expect(crossResult.isError).toBeFalsy();
    expect(toolContentText(crossResult.content)).toContain("dest-ok");
    expect(destHeaders["authorization"]).toBeUndefined();
    expect(destHeaders["x-api-key"]).toBeUndefined();
    expect(destHeaders["cookie"]).toBeUndefined();

    const sameResult = await tool.execute(
      { urls: [`http://127.0.0.1:${origin.port}/same-start`], headers },
      makeCtx(),
    );
    expect(sameResult.isError).toBeFalsy();
    expect(toolContentText(sameResult.content)).toContain("same-ok");
    expect(sameOriginHeaders["authorization"]).toBe("Bearer super-secret");
    expect(sameOriginHeaders["x-api-key"]).toBe("top-secret");
    expect(sameOriginHeaders["cookie"]).toBe("session=abc");
  });

  it("treats [1-5] and {a,b} in URLs literally without glob amplification", async () => {
    const requestedUrls: string[] = [];
    const { port } = await startServer((req, res) => {
      requestedUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("literal-ok");
    });
    const tool = createCurlTool({ allowPrivateNetworks: true });
    const result = await tool.execute(
      { urls: [`http://127.0.0.1:${port}/items/[1-5]/{a,b}`] },
      makeCtx(),
    );
    expect(result.isError).toBeFalsy();
    expect(requestedUrls).toHaveLength(1);
    expect(toolContentText(result.content)).toContain("literal-ok");
  });

  it("truncates oversized streaming responses at 8000 chars without buffering unbounded bodies", async () => {
    const { port } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(50_000));
    });
    const tool = createCurlTool({ allowPrivateNetworks: true });
    const result = await tool.execute(
      { urls: [`http://127.0.0.1:${port}/big`] },
      makeCtx(),
    );
    expect(result.isError).toBeFalsy();
    const details = result.details as { results: Array<{ body: string }> };
    const body = details.results[0]?.body ?? "";
    expect(body).toContain("[truncated at 8000 chars]");
    expect(body.length).toBeLessThan(8100);
  });

  it("returns clean error results on pre-aborted and in-flight aborted signals", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const tool = createCurlTool({ allowPrivateNetworks: true });
    const preResult = await tool.execute(
      { urls: ["http://127.0.0.1:1/never"] },
      makeCtx(preAborted.signal),
    );
    expect(preResult.isError).toBe(true);
    expect(toolContentText(preResult.content)).toMatch(/aborted/i);

    const { port } = await startServer((_req, res) => {
      // Hold connection open until aborted
      res.writeHead(200, { "content-type": "text/plain" });
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const midResult = await tool.execute(
      { urls: [`http://127.0.0.1:${port}/slow`], timeout: 10 },
      makeCtx(controller.signal),
    );
    expect(midResult.isError).toBe(true);
    expect(toolContentText(midResult.content)).toMatch(/aborted/i);
  });

  it("blocks hostnames whose DNS lookup resolves to a private IP", async () => {
    vi.resetModules();
    vi.doMock("node:dns/promises", () => ({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
    }));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const { createCurlTool: createMockedCurlTool } = await import("../src/tools/curl.js");
      const tool = createMockedCurlTool();
      const result = await tool.execute(
        { urls: ["https://rebind.example.test/data"] },
        makeCtx(),
      );
      expect(result.isError).toBe(true);
      expect(toolContentText(result.content)).toContain("10.0.0.5");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("node:dns/promises");
      vi.resetModules();
    }
  });

  it("enforces max 5 redirects and rejects non-http redirect targets", async () => {
    const { port } = await startServer((req, res) => {
      if (req.url === "/file-redir") {
        res.writeHead(302, { location: "file:///etc/passwd" });
        res.end();
        return;
      }
      const step = Number((req.url ?? "/0").slice(1)) || 0;
      res.writeHead(302, { location: `/${step + 1}` });
      res.end();
    });
    const tool = createCurlTool({ allowPrivateNetworks: true });

    const loopResult = await tool.execute(
      { urls: [`http://127.0.0.1:${port}/0`] },
      makeCtx(),
    );
    expect(loopResult.isError).toBe(true);
    expect(toolContentText(loopResult.content)).toContain("Too many redirects");

    const protoResult = await tool.execute(
      { urls: [`http://127.0.0.1:${port}/file-redir`] },
      makeCtx(),
    );
    expect(protoResult.isError).toBe(true);
    expect(toolContentText(protoResult.content)).toContain("Unsupported URL protocol");
  });
});
