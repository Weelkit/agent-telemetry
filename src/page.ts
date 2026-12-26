/** Turns what the browser script posted into a `PageEvent`. Everything in it was chosen by the client. */

import { canonicalizePath } from "./hygiene";
import { parsePublicHosts } from "./rfc9421";
import { redactText } from "./redact";
import type { VendorMarker } from "./registry";
import type { PageInfo } from "./schema";

export const MAX_BEACON_BYTES = 4096;

const VISIBLE_STEPS: readonly number[] = [0, 1000, 3000, 10000, 30000, 60000, 180000, 600000];
const SCROLL_STEPS: readonly number[] = [0, 25, 50, 75, 100];
const NAVS: ReadonlyMap<unknown, PageInfo["nav"]> = new Map(
  (["load", "reload", "back_forward", "bfcache", "prerender", "spa"] as const).map((n) => [n, n] as const),
);

const match = (v: unknown, re: RegExp): string | undefined => (typeof v === "string" && re.test(v) ? v : undefined);

export interface ParsedPage {
  /** `path` is not yet redacted. */
  page: PageInfo;
  token?: string;
  marker?: VendorMarker;
}

/** Returns null unless the payload is one that the current script could have sent. */
export function parseBeacon(raw: unknown): ParsedPage | null {
  let data = raw;
  if (typeof data === "string") {
    if (data.length > MAX_BEACON_BYTES) return null;
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (typeof data !== "object" || data === null) return null;
  const o = data as Record<string, unknown>;
  const instance = match(o.n, /^[A-Za-z0-9_-]{6,32}$/);
  const path = match(o.p, /^\/[!-~]*$/); // `location.pathname` escapes everything else.
  if (o.v !== 2 || !instance || !path || path.length > 2048) return null;
  if (!VISIBLE_STEPS.includes(o.vis as number) || !SCROLL_STEPS.includes(o.sd as number)) return null;
  if (typeof o.q !== "number" || !Number.isInteger(o.q) || o.q < 0 || o.q > 1e6) return null;

  let referrerOrigin: string | undefined;
  const ref = match(o.r, /^(?:https?|android-app):\/\//);
  if (ref && ref.length <= 300) {
    try {
      const url = new URL(ref);
      referrerOrigin = `${url.protocol}//${url.host}`;
    } catch {
      // Not an origin.
    }
  }
  const utmSource = match(o.u, /^[a-z0-9._-]{1,64}$/);
  const aiBrowser = match(o.ah, /^(?:comet|dia|perplexity)$/);
  const marker = match(o.m, /^(?:googsrc=ai-uk|oppref)$/) as VendorMarker | undefined;
  const token = match(o.t, /^wk2\.[A-Za-z0-9_-]{1,100}$/) ?? (o.t ? "invalid" : undefined);

  return {
    ...(token ? { token } : {}),
    ...(marker ? { marker } : {}),
    page: {
      instance,
      seq: o.q,
      path: canonicalizePath(path),
      nav: NAVS.get(o.y) ?? "load",
      embedded: o.e === 1,
      ...(referrerOrigin ? { referrerOrigin } : {}),
      ...(utmSource && redactText(utmSource) === utmSource ? { utmSource } : {}), // Not somebody's token.
      visibleMs: o.vis as PageInfo["visibleMs"],
      scrollPct: o.sd as PageInfo["scrollPct"],
      interacted: o.li === 1,
      automation: typeof o.at === "number" ? o.at & 3 : 0,
      ...(o.c === 1 && !token ? { cached: true as const } : {}),
      ...(aiBrowser ? { aiBrowser } : {}),
    },
  };
}

const isOwnHost = (name: string, host: string, publicHosts: readonly string[]) => name === host.toLowerCase() || parsePublicHosts(publicHosts).some((h) => h.host === name);
const stripWww = (host: string) => host.toLowerCase().replace(/^www\./, "");

function httpOriginHost(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Is this address the site's own? The browser script reports every referrer, because only the server knows all
 * names of the site. `Origin` is the one that the visitor sees, also behind a proxy that changes `Host`.
 */
export function isOwnOrigin(origin: string, headers: Headers, host: string, publicHosts: readonly string[] = []): boolean {
  if (origin === headers.get("origin")) return true;
  const target = httpOriginHost(origin);
  if (!target) return false;
  const bare = stripWww(target);
  const reqOrigin = httpOriginHost(headers.get("origin"));
  if (reqOrigin && stripWww(reqOrigin) === bare) return true;
  return bare === stripWww(host) || parsePublicHosts(publicHosts).some((h) => stripWww(h.host) === bare);
}

/**
 * Was this posted by a page of this site? Pages cannot change these two headers. A
 * program can leave them out, which gains it nothing: without a good token its events count as unbound.
 */
export function isSameSitePost(headers: Headers, host: string, publicHosts: readonly string[] = []): boolean {
  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite === "same-origin") return true;
  const origin = headers.get("origin");
  if (origin === null) return fetchSite === null || fetchSite === "none";
  try {
    return isOwnHost(new URL(origin).host, host, publicHosts);
  } catch {
    return false;
  }
}
