import type { SearchParams, SearchProvider, SearchResponse, SearchSource } from "../types.js";
import { SearchProviderError } from "../types.js";
import { clampLimit } from "./utils.js";

function parseEndpoint(): URL {
  const raw = process.env["SEARXNG_ENDPOINT"]?.trim();
  if (!raw) {
    throw new SearchProviderError("searxng", "SEARXNG_ENDPOINT is not set");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SearchProviderError("searxng", `Invalid SEARXNG_ENDPOINT URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SearchProviderError(
      "searxng",
      `Unsupported SEARXNG_ENDPOINT protocol: ${parsed.protocol}`,
    );
  }
  return parsed;
}

export const searxngProvider: SearchProvider = {
  id: "searxng",
  label: "SearXNG",
  isAvailable: () => {
    try {
      parseEndpoint();
      return true;
    } catch {
      return false;
    }
  },
  async search(params: SearchParams): Promise<SearchResponse> {
    const base = parseEndpoint();
    const searchUrl = new URL(base.toString());
    searchUrl.pathname = `${searchUrl.pathname.replace(/\/+$/, "")}/search`;
    searchUrl.searchParams.set("format", "json");
    searchUrl.searchParams.set("q", params.query);
    if (params.recency) {
      searchUrl.searchParams.set("time_range", params.recency);
    }
    const response = await fetch(searchUrl, {
      headers: { accept: "application/json" },
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (!response.ok) {
      throw new SearchProviderError("searxng", `SearXNG returned ${response.status}`, response.status);
    }
    const json = (await response.json()) as Record<string, unknown>;
    const results = Array.isArray(json["results"]) ? json["results"] : [];
    const sources: SearchSource[] = [];
    for (const raw of results) {
      if (!raw || typeof raw !== "object") continue;
      if (!("url" in raw) || typeof raw.url !== "string") continue;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(raw.url);
      } catch {
        continue;
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") continue;
      const source: SearchSource = {
        title: "title" in raw && typeof raw.title === "string" ? raw.title : parsedUrl.toString(),
        url: parsedUrl.toString(),
      };
      if ("content" in raw && typeof raw.content === "string") source.snippet = raw.content;
      sources.push(source);
    }
    return {
      provider: "searxng",
      sources: sources.slice(0, clampLimit(params.limit)),
    };
  },
};
