import type { SearchSource } from "./types.js";

export type QueryConstraints = {
  includeSites: string[];
  excludeSites: string[];
  includeFileTypes: string[];
};

function normalizeSite(site: string): string {
  return site.toLowerCase().replace(/^www\./, "");
}

export function parseQueryConstraints(query: string): QueryConstraints {
  const includeSites: string[] = [];
  const excludeSites: string[] = [];
  const includeFileTypes: string[] = [];
  const tokenPattern = /(^|\s)(-?site:)([^\s]+)|(^|\s)filetype:([^\s]+)/gi;
  for (const match of query.matchAll(tokenPattern)) {
    const op = match[2]?.toLowerCase();
    if (op === "site:" && match[3]) {
      const site = normalizeSite(match[3]);
      if (site) includeSites.push(site);
    } else if (op === "-site:" && match[3]) {
      const site = normalizeSite(match[3]);
      if (site) excludeSites.push(site);
    } else if (match[5]) {
      const fileType = match[5].toLowerCase().replace(/^\.+/, "");
      if (fileType) includeFileTypes.push(fileType);
    }
  }
  return {
    includeSites,
    excludeSites,
    includeFileTypes,
  };
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function matchesSite(host: string, site: string): boolean {
  const normalized = normalizeSite(site);
  if (!normalized) return false;
  return host === normalized || host.endsWith(`.${normalized}`);
}

export function filterSources(
  sources: SearchSource[],
  constraints: QueryConstraints,
): SearchSource[] {
  return sources.filter((source) => {
    const parsed = parseUrl(source.url);
    if (!parsed) return false;
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    if (!host) return false;
    if (constraints.includeSites.length > 0) {
      if (!constraints.includeSites.some((site) => matchesSite(host, site))) return false;
    }
    if (constraints.excludeSites.some((site) => matchesSite(host, site))) return false;
    if (constraints.includeFileTypes.length > 0) {
      const pathname = parsed.pathname.toLowerCase();
      const segment = pathname.slice(pathname.lastIndexOf("/") + 1);
      if (
        !constraints.includeFileTypes.some((rawType) => {
          const type = rawType.toLowerCase().replace(/^\.+/, "");
          return (
            type.length > 0 &&
            segment.length > type.length + 1 &&
            segment.endsWith(`.${type}`)
          );
        })
      ) {
        return false;
      }
    }
    return true;
  });
}
