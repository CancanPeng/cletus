import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { AgentTool, ToolResult } from "@cletus/agent";

const MAX_CONCURRENCY = 8;
const MAX_URLS = 20;
const MAX_REDIRECTS = 5;
const MAX_BODY = 8000;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type CurlResult = {
  url: string;
  status?: number;
  body: string;
  error?: string;
};

export type CurlToolOptions = {
  allowPrivateNetworks?: boolean;
};

function validateUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  }
  return url;
}

function stripHostBrackets(hostname: string): string {
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  const zoneIndex = unbracketed.indexOf("%");
  return zoneIndex >= 0 ? unbracketed.slice(0, zoneIndex) : unbracketed;
}

function parseIpv4(ip: string): [number, number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!match) return undefined;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return undefined;
  return [a, b, c, d];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, broadcast
  return false;
}

function parseIpv6(raw: string): number[] | undefined {
  let addr = stripHostBrackets(raw).toLowerCase();
  if (!addr) return undefined;
  if (addr.includes(".")) {
    const lastColon = addr.lastIndexOf(":");
    if (lastColon < 0) return undefined;
    const v4 = parseIpv4(addr.slice(lastColon + 1));
    if (!v4) return undefined;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(":");
    const values: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
      values.push(parseInt(token, 16));
    }
    return values;
  };
  const left = parsePart(halves[0] ?? "");
  if (!left) return undefined;
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const right = parsePart(halves[1] ?? "");
  if (!right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4(hi: number, lo: number): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isBlockedIpv6(groups: number[]): boolean {
  if (groups.length !== 8) return true;
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  const g3 = groups[3]!;
  const g4 = groups[4]!;
  const g5 = groups[5]!;
  const g6 = groups[6]!;
  const g7 = groups[7]!;

  // Unspecified (::) and loopback (::1)
  const prefixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (prefixZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (prefixZero && g5 === 0xffff) return true;

  // IPv4-compatible IPv6 (::/96)
  if (prefixZero && g5 === 0 && isBlockedIpv4(embeddedIpv4(g6, g7))) return true;

  // IPv4-translated IPv6 (::ffff:0:0:0/96)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0xffff &&
    g5 === 0 &&
    isBlockedIpv4(embeddedIpv4(g6, g7))
  ) {
    return true;
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    isBlockedIpv4(embeddedIpv4(g6, g7))
  ) {
    return true;
  }

  // 6to4 (2002::/16) carrying an embedded IPv4 address
  if (g0 === 0x2002 && isBlockedIpv4(embeddedIpv4(g1, g2))) return true;

  // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;

  // Unique-local IPv6 (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true;

  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

function isBlockedIp(rawIp: string): boolean {
  const ip = stripHostBrackets(rawIp);
  const version = isIP(ip);
  if (version === 4) {
    const octets = parseIpv4(ip);
    return !octets || isBlockedIpv4(octets);
  }
  if (version === 6) {
    const groups = parseIpv6(ip);
    return !groups || isBlockedIpv6(groups);
  }
  return true;
}

async function lookupWithAbort(
  host: string,
  signal?: AbortSignal,
): Promise<Array<{ address: string; family: number }>> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const lookupPromise = lookup(host, { all: true, verbatim: true });
  if (!signal) return await lookupPromise;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  lookupPromise.catch(() => {});
  try {
    return await Promise.race([lookupPromise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function assertHostAllowed(
  url: URL,
  allowPrivateNetworks: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  }
  if (allowPrivateNetworks) return;
  const host = stripHostBrackets(url.hostname);
  const cleanHost = host.replace(/\.+$/, "").toLowerCase();
  if (!cleanHost) {
    throw new Error("URL is missing a host");
  }
  if (cleanHost === "localhost" || cleanHost.endsWith(".localhost")) {
    throw new Error(`Blocked request to private/local host: ${url.hostname}`);
  }
  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) {
      throw new Error(`Blocked request to private/local IP: ${host}`);
    }
    return;
  }
  const addresses = await lookupWithAbort(host, signal);
  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${host}`);
  }
  for (const entry of addresses) {
    if (isBlockedIp(entry.address)) {
      throw new Error(
        `Blocked request to ${host}: resolves to private/local IP ${entry.address}`,
      );
    }
  }
}

function sliceSafeEnd(str: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (str.length <= maxLen) return str;
  const last = str.charCodeAt(maxLen - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return str.slice(0, maxLen - 1);
  }
  return str.slice(0, maxLen);
}

async function readBoundedText(
  response: Response,
  maxChars: number,
): Promise<{ body: string; truncated: boolean }> {
  const stream = response.body;
  if (!stream) return { body: "", truncated: false };
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let body = "";
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const chunk = decoder.decode(value, { stream: true });
      if (body.length + chunk.length > maxChars) {
        body += sliceSafeEnd(chunk, maxChars - body.length);
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      body += chunk;
    }
    if (!truncated) {
      const tail = decoder.decode();
      if (tail) {
        if (body.length + tail.length > maxChars) {
          body += sliceSafeEnd(tail, maxChars - body.length);
          truncated = true;
        } else {
          body += tail;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { body, truncated };
}

function formatErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause;
    if (cause instanceof Error && cause.message) {
      return `${error.message}: ${cause.message}`;
    }
    return error.message;
  }
  return String(error);
}

async function fetchOne(
  initialUrl: URL,
  timeoutSeconds: number,
  headers: Record<string, string>,
  allowPrivateNetworks: boolean,
  signal?: AbortSignal,
): Promise<CurlResult> {
  const label = initialUrl.toString();
  if (signal?.aborted) {
    return { url: label, body: "", error: "Aborted" };
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new Error(`Request timed out after ${timeoutSeconds}s`));
  }, timeoutSeconds * 1000);
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    let currentUrl = initialUrl;
    let currentHeaders: Record<string, string> = { ...headers };

    for (let redirects = 0; ; redirects += 1) {
      await assertHostAllowed(currentUrl, allowPrivateNetworks, requestSignal);
      const response = await fetch(currentUrl, {
        method: "GET",
        headers: currentHeaders,
        redirect: "manual",
        signal: requestSignal,
      });

      const location = response.headers.get("location");
      if (REDIRECT_STATUSES.has(response.status) && location !== null) {
        await response.body?.cancel().catch(() => {});
        if (redirects >= MAX_REDIRECTS) {
          return {
            url: label,
            body: "",
            error: `Too many redirects (max ${MAX_REDIRECTS})`,
          };
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return {
            url: label,
            body: "",
            error: `Invalid redirect location: ${location}`,
          };
        }
        if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
          return {
            url: label,
            body: "",
            error: `Unsupported URL protocol: ${nextUrl.protocol}`,
          };
        }
        if (nextUrl.origin !== currentUrl.origin) {
          currentHeaders = {};
        }
        currentUrl = nextUrl;
        continue;
      }

      const { body, truncated } = await readBoundedText(response, MAX_BODY);
      return {
        url: label,
        status: response.status,
        body: truncated ? `${body}\n[truncated at ${MAX_BODY} chars]` : body,
      };
    }
  } catch (error) {
    if (signal?.aborted) {
      return { url: label, body: "", error: "Aborted" };
    }
    if (timeoutController.signal.aborted) {
      return {
        url: label,
        body: "",
        error: `Request timed out after ${timeoutSeconds}s`,
      };
    }
    return { url: label, body: "", error: formatErrorDetail(error) };
  } finally {
    clearTimeout(timer);
  }
}

export function createCurlTool(opts?: CurlToolOptions): AgentTool {
  const allowPrivateNetworks = opts?.allowPrivateNetworks ?? false;
  return {
    name: "curl",
    snippet: "Fetch multiple URLs in parallel",
    description:
      "Fetch up to 20 HTTP/HTTPS URLs concurrently and return a labeled response per URL.",
    parameters: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          minItems: 1,
          maxItems: MAX_URLS,
          items: { type: "string" },
          description: "URLs to fetch concurrently",
        },
        timeout: { type: "number", description: "Per-request timeout in seconds" },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional HTTP headers",
        },
      },
      required: ["urls"],
      additionalProperties: false,
    },
    async execute(params, ctx): Promise<ToolResult> {
      const rawUrls = Array.isArray(params["urls"]) ? params["urls"] : [];
      const urls: URL[] = [];
      for (const value of rawUrls.slice(0, MAX_URLS)) {
        try {
          urls.push(validateUrl(String(value)));
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
          };
        }
      }
      if (urls.length === 0) {
        return { isError: true, content: [{ type: "text", text: "curl requires urls" }] };
      }
      const rawTimeout = Number(params["timeout"] ?? 20);
      const timeoutSeconds = Number.isFinite(rawTimeout)
        ? Math.min(Math.max(rawTimeout, 1), 120)
        : 20;
      const headers: Record<string, string> = {};
      if (
        params["headers"] &&
        typeof params["headers"] === "object" &&
        !Array.isArray(params["headers"])
      ) {
        for (const [key, value] of Object.entries(params["headers"])) {
          if (typeof value !== "string") continue;
          if (!HEADER_NAME_RE.test(key) || /[\r\n\0]/.test(value)) {
            return {
              isError: true,
              content: [{ type: "text", text: `Invalid header: ${key}` }],
            };
          }
          headers[key] = value;
        }
      }

      if (ctx.signal.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: "Request aborted" }],
        };
      }

      const results: CurlResult[] = new Array(urls.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < urls.length) {
          const index = next;
          next += 1;
          const target = urls[index]!;
          if (ctx.signal.aborted) {
            results[index] = { url: target.toString(), body: "", error: "Aborted" };
            continue;
          }
          results[index] = await fetchOne(
            target,
            timeoutSeconds,
            headers,
            allowPrivateNetworks,
            ctx.signal,
          );
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(MAX_CONCURRENCY, urls.length) }, () => worker()),
      );

      const sections: string[] = [];
      for (const result of results) {
        const status = result.status !== undefined ? `HTTP ${result.status}` : "ERROR";
        sections.push(
          `## ${result.url}\n${status}${result.error ? `\n${result.error}` : ""}\n${result.body}`.trimEnd(),
        );
      }
      const text = sections.join("\n\n---\n\n");
      const isError =
        ctx.signal.aborted || results.every((result) => result.error !== undefined);
      return {
        isError,
        content: [{ type: "text", text }],
        details: { results },
      };
    },
  };
}
