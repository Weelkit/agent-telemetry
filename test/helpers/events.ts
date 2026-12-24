import type { Binding, Identity, PageEvent, PageInfo, Referral, RequestEvent } from "../../src/schema";

type Deep<T> = { [K in keyof T]?: T[K] extends object | null | undefined ? Deep<NonNullable<T[K]>> | null : T[K] };

/** Ids and times that are the same on every run. */
export const T0 = Date.UTC(2026, 11, 1, 12);
export const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
export const id = (n: number) => `019ad9a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
export const tokenId = (n: number) => `token${String(n).padStart(11, "0")}`;

const sdk = { name: "@weelkit/agent-telemetry", v: "0.1.0", registry: "2026-12-22", ipSnapshot: "2026-12-22" };

/** An ordinary page request by Chrome, with `over` laid on top. */
export function request(n: number, over: Deep<RequestEvent> = {}, minutes = 0): RequestEvent {
  const base = {
    v: 3, kind: "request", eventId: id(n), ts: at(minutes), site: "shop.example", env: "production", sdk,
    request: { method: "GET", path: "/pricing", surface: "html", outcome: "page", status: 200, contentType: "text/html", dest: "document", purpose: "none" },
    tokenId: tokenId(n), client: { kind: "browser", evidence: ["fetch_metadata_navigation:strong"], browser: { family: "chrome", major: 143 } },
    identity: null, signature: null, referral: null, platform: null, net: { visitorKey: "k_visitor0001" }, hint: "browser_pending",
  };
  return merge(base, over) as unknown as RequestEvent;
}

export function page(n: number, over: { page?: Partial<PageInfo>; binding?: Partial<Binding>; net?: PageEvent["net"]; site?: string; referral?: Referral; identity?: Identity } = {}, minutes = 1): PageEvent {
  const base = {
    v: 3, kind: "page", eventId: id(500_000 + n * 100 + (over.page?.seq ?? 0)), ts: at(minutes), site: "shop.example", env: "production", sdk,
    page: { instance: `instance${String(n).padStart(4, "0")}`, seq: 0, path: "/pricing", nav: "load", embedded: false, visibleMs: 0, scrollPct: 0, interacted: false, automation: 0 },
    binding: { status: "ok", tokenId: tokenId(n), ageSec: 2, edgeKind: "browser", samePath: true, sameClient: true },
    net: { visitorKey: "k_visitor0001" },
  };
  return merge(base, over) as unknown as PageEvent;
}

function merge(base: unknown, over: unknown): unknown {
  if (typeof over !== "object" || over === null || Array.isArray(over) || typeof base !== "object" || base === null) return over;
  const out = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete out[k];
    else out[k] = k in out ? merge(out[k], v) : v;
  }
  return out;
}
