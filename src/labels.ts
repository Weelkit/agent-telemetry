/**
 * Final labels, made from the events alone. Needs no account and no database.
 *
 * - `labelEvents(events)` labels a finished set, such as one day of NDJSON.
 * - `createLabeler()` does the same while events arrive, in the memory of one process.
 * - `labelRequest()` and `labelPage()` are the rules, without any state.
 *
 * First match wins:
 *
 * | # | What is known                                              | Label                      | Confidence |
 * |---|------------------------------------------------------------|----------------------------|------------|
 * | 1 | Identity proven by signature, address or platform          | its class                  | verified; strong when the address list is over 90 days old |
 * | 2 | Named, but a complete and fresh list says it is not them   | `automation`               | strong; with a browser's headers, see below |
 * | 3 | Named, cannot be checked                                   | its class                  | weak       |
 * | 4 | Automation says so itself                                  | `automation`               | strong     |
 * | 5 | HTTP library or MCP client                                 | `automation`, `mcp_client` | strong     |
 * | 6 | Page event with a genuine token, somebody used the page    | `browser_interactive`      | strong or moderate |
 * | 7 | The same, nobody did                                       | `browser_no_input`         | moderate   |
 * | 8 | A browser got a page with a token, no page event came, on a site where they do arrive | `browser_no_page_event` | weak |
 * | 9 | Anything else                                              | `unknown`                  | weak       |
 *
 * A cache may have kept a page for others. So what the server knew about a request (rules 1 to 5) goes to
 * its page event only if both came from the same visitor, and the other way round. A page event can also
 * name its own sender, which holds wherever the page came from.
 *
 * A false name alone does not make a browser a program, because people change their User-Agent too. So with
 * the headers of a browser, rule 2 gives `unknown` until a page event shows more, and never `strong`.
 *
 * Every rule looks at a set of events and never at their order, so late and repeated deliveries end in the
 * same labels. `browser_interactive` means a browser with real input. An agent that drives a real browser
 * gets it too.
 */

import type { AgentClass, Binding, Identity, PageEvent, Referral, RequestEvent, TelemetryEvent } from "./schema";

export type FinalLabel = AgentClass | "mcp_client" | "automation" | "browser_interactive" | "browser_no_input" | "browser_no_page_event" | "unknown";

/** A word and not a percentage, until there is data to justify one. */
export type Confidence = "verified" | "strong" | "moderate" | "weak";

export type LabelReason =
  | "signature"
  | "address"
  /** The address list was over 90 days old. Its addresses may belong to somebody else by now. */
  | "old_list"
  | "platform"
  | "claimed_only"
  | "signature_replayed"
  | "spoofed_identity"
  | "declared_automation"
  | "http_library"
  | "mcp"
  | "input"
  | "no_input"
  /** The page event came from another address or browser than the request. Phones do that, and so do caches. */
  | "client_changed"
  /** Nobody can say whether both came from the same visitor: the server does not know the address. See `trustProxy`. */
  | "client_unchecked"
  /** The edge could not tell whether this was a browser. Typical for old ones. */
  | "unsure_at_edge"
  | "no_page_event"
  | "no_token"
  /** The browser showed its own copy of the page, so its token was not sent. */
  | "browser_cache"
  /** Genuine, but over 48 hours old, as on a page that a CDN has kept for days. */
  | "expired_token"
  | "bad_token"
  /** More than one page load used this token, so the page came from a cache. */
  | "shared_token"
  | "too_many_pages";

export interface Label {
  label: FinalLabel;
  confidence: Confidence;
  reasons: LabelReason[];
  agent?: { name: string; operator?: string };
}

/**
 * Where a page event may be counted.
 *
 * - `headline`: a page view. This site made the page, however long ago.
 * - `unbound`: no usable token. Anybody can post such an event, so report these apart.
 * - `suspect`: a forged token, or one visitor with far too many views of one page.
 * - `embedded`: the page ran inside a frame.
 * - `error_page`: not a view.
 */
export type Series = "headline" | "unbound" | "suspect" | "embedded" | "error_page";

export interface PageLabel extends Label {
  series: Series;
}

export interface RequestContext {
  /** Page events that carry this request's `tokenId`. Others are ignored. */
  pages?: readonly PageEvent[];
  /** Page events are known to arrive from this site, so a missing one means something. */
  beaconWorks?: boolean;
  /** What your own check of `net.ip` against the vendor's current list said. */
  recheck?: "match" | "miss";
  /** The signature's nonce was seen before. */
  replayed?: boolean;
}

const OLD_LIST_SEC = 90 * 86_400;

const label = (value: FinalLabel, confidence: Confidence, ...reasons: LabelReason[]): Label => ({ label: value, confidence, reasons });

/** Rules 1 to 3. Null when the name is false. */
function fromIdentity(identity: Identity, { recheck, replayed }: RequestContext): Label | null {
  const { method, snapshotAgeSec = 0 } = identity.edgeCheck;
  const agent = { name: identity.name, ...(identity.operator ? { operator: identity.operator } : {}) };
  const bySignature = method === "signature";
  const byList = method === "ip_snapshot";
  const proven = identity.status === "verified" && !(bySignature && replayed) && !(byList && recheck === "miss");
  const isOld = byList && snapshotAgeSec > OLD_LIST_SEC;
  if (proven && !isOld) return { ...label(identity.class, "verified", bySignature ? "signature" : method === "platform" ? "platform" : "address"), agent };
  if (recheck === "match") return { ...label(identity.class, "verified", "address"), agent };
  if (proven) return { ...label(identity.class, "strong", "address", "old_list"), agent };
  if (identity.status === "mismatch" || (recheck === "miss" && identity.status === "claimed")) return null;
  return { ...label(identity.class, "weak", "claimed_only", ...(bySignature && replayed ? (["signature_replayed"] as const) : [])), agent };
}

/** Rules 1 to 5: what the request says by itself. */
function fromRequest(event: RequestEvent, context: RequestContext): Label | null {
  const { identity, client } = event;
  if (identity) return fromIdentity(identity, context) ?? (client.kind === "browser" ? label("unknown", "weak", "spoofed_identity") : label("automation", "strong", "spoofed_identity"));
  if (client.kind === "automated_browser") return label("automation", "strong", "declared_automation");
  if (event.request.surface === "mcp" && client.kind !== "browser") return label("mcp_client", "strong", "mcp");
  if (client.kind === "http_client") return label("automation", "strong", "http_library");
  return null;
}

/** A browser under a false name. The page event may tell more. */
const isDisguised = (known: Label | null) => known?.label === "unknown";

/** An unverifiable self-named bot claim (e.g. a phone/browser UA containing "bot"). */
const isUnverifiedSelfNamed = (identity: Identity | null | undefined) =>
  Boolean(identity && identity.status === "claimed" && !identity.verifiable && identity.operator === "unknown");

/** What the browser itself said, without the name in its User-Agent. */
const IN_PAGE = 3;

export interface PageContext extends RequestContext {
  /** The request event with the page event's `tokenId`, if there is one. Not needed for people. */
  request?: RequestEvent;
  /** This visitor has more views with this token than `maxPagesPerVisitor`. */
  crowded?: boolean;
  /** More than one page load used this token. */
  shared?: boolean;
}

/** Labels one page view. Pass the merged snapshots of one `page.instance`, see `mergePages`. */
export function labelPage(event: PageEvent, context: PageContext = {}): PageLabel {
  const { page, binding } = event;
  const genuine = binding.status === "ok" || binding.status === "expired";
  const series: Series =
    binding.status === "bad" || context.crowded
      ? "suspect"
      : binding.errorPage && page.nav !== "spa" // The token is about the page that was loaded, not about those opened from it.
        ? "error_page"
        : page.embedded
          ? "embedded"
          : genuine
            ? "headline"
            : "unbound";
  const result = (l: Label): PageLabel => ({ ...l, reasons: context.crowded ? [...l.reasons, "too_many_pages"] : l.reasons, series });

  const { sameClient: same } = binding;
  const known = !genuine ? null : context.request ? fromRequest(context.request, context) : binding.edgeKind === "automated" ? label("automation", "strong", "declared_automation") : null;
  const unverifiedClaimedBrowser = Boolean(
    genuine &&
      same === true &&
      context.request?.client.kind === "browser" &&
      isUnverifiedSelfNamed(context.request.identity) &&
      page.interacted &&
      (page.automation & IN_PAGE) === 0,
  );
  const disguised = same === true && (isDisguised(known) || unverifiedClaimedBrowser);
  // Who sent this event. A name without proof does not outweigh what is known about the same visitor's request.
  const sender = event.identity ? fromIdentity(event.identity, {}) : null;
  if (sender && (sender.confidence !== "weak" || !(known && same === true))) return result(sender);
  if (known && same === true && !disguised) return result(known);
  if (page.automation & (disguised ? IN_PAGE : ~0)) return result(label("automation", "strong", "declared_automation"));
  if (binding.status === "bad") return result(label("unknown", "weak", "bad_token"));
  if (!genuine) {
    return result(label(page.interacted ? "browser_interactive" : "browser_no_input", "weak", page.interacted ? "input" : "no_input", page.cached ? "browser_cache" : "no_token"));
  }
  // A program asked for this page, and it may have been the one that ran it.
  if (known && same === undefined && !context.shared) return result(label("unknown", "weak", "client_unchecked"));
  return result(fromUse(page.interacted, { same, shared: context.shared, expired: binding.status === "expired", unsure: binding.edgeKind === "unknown", disguised }));
}

/** Rules 6 and 7. */
function fromUse(interacted: boolean, { same, shared, expired, unsure, disguised }: { same?: boolean; shared?: boolean; expired?: boolean; unsure?: boolean; disguised?: boolean }): Label {
  const doubts: LabelReason[] = [];
  if (same !== true) doubts.push(same === false ? "client_changed" : "client_unchecked");
  if (expired) doubts.push("expired_token");
  if (unsure) doubts.push("unsure_at_edge");
  if (disguised) doubts.push("spoofed_identity");
  return label(interacted ? "browser_interactive" : "browser_no_input", interacted && doubts.length === 0 ? "strong" : "moderate", interacted ? "input" : "no_input", ...doubts, ...(shared ? (["shared_token"] as const) : []));
}

// ── In words ────────────────────────────────────────────────────────────────────────────────────

export type VisitorKind = "browser_with_input" | "browser" | "ai_crawler" | "ai_fetcher" | "ai_agent" | "other_bot" | "mcp_client" | "automation" | "unknown";

/** Who a label is about, for a report or a live view. */
export interface Visitor {
  kind: VisitorKind;
  /** What a bot or agent calls itself. */
  name?: string;
  /** Its operator, for example `openai`. */
  vendor?: string;
  confidence: Confidence;
  /** The AI product that sent this browser here. */
  referral?: Referral;
  /** An AI browser that gives its name, for example `comet`. Most do not. */
  aiBrowser?: string;
  /** All of it in one line. */
  summary: string;
}

const KINDS: Record<FinalLabel, readonly [VisitorKind, string]> = {
  browser_interactive: ["browser_with_input", "Browser with input"],
  browser_no_input: ["browser", "Browser, no input seen"],
  browser_no_page_event: ["browser", "Browser that never ran the script"],
  ai_training_crawler: ["ai_crawler", "AI crawler"],
  ai_search_crawler: ["ai_crawler", "AI crawler"],
  ai_user_fetch: ["ai_fetcher", "AI fetcher for a user"],
  ai_agent: ["ai_agent", "AI agent"],
  search_crawler: ["other_bot", "Other bot"],
  unfurler: ["other_bot", "Other bot"],
  monitor: ["other_bot", "Other bot"],
  feed_reader: ["other_bot", "Other bot"],
  other_bot: ["other_bot", "Other bot"],
  mcp_client: ["mcp_client", "MCP client"],
  automation: ["automation", "Automated browser or program, vendor unknown"],
  unknown: ["unknown", "Unknown"],
};

/**
 * Says who is there, in the words that the evidence allows. "Browser with input" is as far as it goes: an agent
 * that drives a real browser looks the same as somebody at a keyboard.
 */
export function describeVisitor({ label: { label, confidence, agent }, referral, event }: Pick<LabelUpdate, "label" | "referral" | "event">): Visitor {
  const [kind, words] = KINDS[label];
  const aiBrowser = kind.startsWith("browser") && event.kind === "page" ? event.page.aiBrowser : undefined;
  const summary = agent
    ? `${words}: ${agent.name}${agent.operator ? ` by ${agent.operator}` : ""}, ${confidence === "weak" ? "claimed" : confidence}`
    : words + (aiBrowser ? ` (calls itself ${aiBrowser})` : "") + (referral ? `, from ${referral.paid ? "an advertisement in " : ""}${referral.source}` : "");
  return {
    kind,
    ...(agent ? { name: agent.name } : {}),
    ...(agent?.operator ? { vendor: agent.operator } : {}),
    confidence,
    ...(referral ? { referral } : {}),
    ...(aiBrowser ? { aiBrowser } : {}),
    summary,
  };
}

// ── Requests ────────────────────────────────────────────────────────────────────────────────────

interface Use {
  views: number;
  interacted: number;
  automation: number;
  /** Views that opened the page, and views that loaded it again. */
  opened: number;
  again: number;
}
/** What the page events of one token add up to. Counts, so that one event costs the same however many came before. */
interface Tally {
  /** From the visitor who made the request, from an unknown address, and from somebody else. */
  own: Use;
  unchecked: Use;
  others: Use;
  /** Page loads. One response is one load, unless a cache repeats it. */
  loads: number;
  /** Names under which the visitor's own page events came, as labels, and how often. */
  named?: Map<string, number>;
}
const newUse = (): Use => ({ views: 0, interacted: 0, automation: 0, opened: 0, again: 0 });
const newTally = (): Tally => ({ own: newUse(), unchecked: newUse(), others: newUse(), loads: 0 });

/** Is this how a visit begins? Loading a page again repeats where the visitor came from. */
const isLanding = ({ nav, embedded }: PageEvent["page"]) => (nav === "load" || nav === "prerender") && !embedded;

function weigh(tally: Tally, { page, binding, identity }: PageEvent, by: 1 | -1): void {
  const use = binding.sameClient === true ? tally.own : binding.sameClient === undefined ? tally.unchecked : tally.others;
  use.views += by;
  if (page.interacted) use.interacted += by;
  if (page.automation & (binding.sameClient ? IN_PAGE : ~0)) use.automation += by;
  if (page.nav !== "spa" && page.nav !== "bfcache") tally.loads += by;
  if (isLanding(page)) use.opened += by;
  if (page.nav === "reload" || page.nav === "back_forward") use.again += by;
  const sender = use === tally.own && identity ? fromIdentity(identity, {}) : null;
  if (!sender) return;
  const key = JSON.stringify(sender);
  const count = ((tally.named ??= new Map()).get(key) ?? 0) + by;
  if (count > 0) tally.named.set(key, count);
  else tally.named.delete(key);
}

const SUREST_FIRST: readonly Confidence[] = ["verified", "strong", "moderate", "weak"];

/** The best proven of the names under which a visitor's own page events came. */
function bestName({ named }: Tally): Label | undefined {
  if (!named?.size) return undefined;
  const names = [...named.keys()].sort().map((text) => JSON.parse(text) as Label);
  return names.sort((a, b) => SUREST_FIRST.indexOf(a.confidence) - SUREST_FIRST.indexOf(b.confidence))[0];
}

/** Only a page that carried a token can have a page event that is missed. The script does not run in a PDF. */
const expectsPageEvent = ({ client, request, tokenId }: RequestEvent) => client.kind === "browser" && request.outcome === "page" && request.surface === "html" && tokenId !== null;

function decideRequest(event: RequestEvent, context: RequestContext, tally: Tally): Label {
  const { own, unchecked, others, loads } = tally;
  const known = fromRequest(event, context);
  const unverifiedClaimedBrowser = Boolean(
    event.client.kind === "browser" &&
      isUnverifiedSelfNamed(event.identity) &&
      own.views > 0 &&
      own.interacted > 0 &&
      own.automation === 0,
  );
  const disguised = isDisguised(known) || unverifiedClaimedBrowser;
  if (known && !(disguised && own.views > 0)) return known;
  const name = bestName(tally);
  if (name && !(disguised && name.confidence === "weak")) return name;
  const shared = loads > 1;
  const unsure = event.client.kind !== "browser";
  if (own.automation > 0) return label("automation", "strong", "declared_automation");
  if (own.views > 0) return fromUse(own.interacted > 0, { same: true, shared, unsure, disguised });
  // With one load and an unknown address it was most likely the same visitor. Not sure enough to accuse, though.
  if (unchecked.views > 0) return shared || unchecked.automation > 0 ? label("unknown", "weak", shared ? "shared_token" : "client_unchecked") : fromUse(unchecked.interacted > 0, { unsure });
  // Others read a copy. That says nothing about who asked for the original.
  if (others.views > 0) return label("unknown", "weak", "client_changed");
  if (context.beaconWorks && expectsPageEvent(event)) return label("browser_no_page_event", "weak", "no_page_event");
  return label("unknown", "weak");
}

/** A program was not sent by anybody, whoever wrote the link that it opened. */
const isProgram = (l: Label) => l.agent !== undefined || l.label === "automation" || l.label === "mcp_client";

/** Labels one request. */
export function labelRequest(event: RequestEvent, context: RequestContext = {}): Label {
  const tally = newTally();
  for (const page of context.pages ?? []) if (page.binding.status === "ok" && page.binding.tokenId === event.tokenId) weigh(tally, page, 1);
  return decideRequest(event, context, tally);
}

// ── Page views ──────────────────────────────────────────────────────────────────────────────────

const BEST_FIRST: ReadonlyArray<Binding["status"]> = ["ok", "expired", "absent", "unchecked", "bad"];

/** `first`, and what `second` adds when it is about the same token. A phone that changes networks was the same client before. */
function joinBindings(first: Binding, second: Binding): Binding {
  if (first.tokenId !== second.tokenId || first.status !== second.status) return first;
  const sameClient = first.sameClient || second.sameClient ? true : (first.sameClient ?? second.sameClient);
  return sameClient === undefined ? first : { ...first, sameClient };
}

/** One of two, the same whichever comes first. */
function pick<T>(a: T | undefined, b: T | undefined, rank: (v: T) => number = () => 0): T | undefined {
  if (!a || !b) return a ?? b;
  return compare([rank(a), JSON.stringify(a)], [rank(b), JSON.stringify(b)]) <= 0 ? a : b;
}

const STATUS_ORDER: ReadonlyArray<Identity["status"]> = ["verified", "claimed", "mismatch"];

/**
 * Joins two snapshots of one page view. Order and repetition do not matter. The script never changes the
 * token of a page, so the binding is the one of the first snapshot with a valid token.
 */
export function mergePages(a: PageEvent, b: PageEvent): PageEvent {
  const [first, last] = compare(orderOf(a), orderOf(b)) <= 0 ? [a, b] : [b, a];
  const firstIsBetter = BEST_FIRST.indexOf(first.binding.status) <= BEST_FIRST.indexOf(last.binding.status);
  const referral = pick(a.referral, b.referral);
  const identity = pick(a.identity, b.identity, (i) => STATUS_ORDER.indexOf(i.status));
  return {
    ...last,
    // The time of the first snapshot says when the page was opened.
    ts: Date.parse(a.ts) <= Date.parse(b.ts) ? a.ts : b.ts,
    binding: firstIsBetter ? joinBindings(first.binding, last.binding) : joinBindings(last.binding, first.binding),
    ...(referral ? { referral } : {}),
    ...(identity ? { identity } : {}),
    page: {
      ...last.page,
      visibleMs: Math.max(a.page.visibleMs, b.page.visibleMs) as PageEvent["page"]["visibleMs"],
      scrollPct: Math.max(a.page.scrollPct, b.page.scrollPct) as PageEvent["page"]["scrollPct"],
      interacted: a.page.interacted || b.page.interacted,
      automation: a.page.automation | b.page.automation,
    },
  };
}

type Order = ReadonlyArray<number | string>;
/** Event ids start with the time, so they settle the rest. */
const orderOf = (e: PageEvent): Order => [e.page.seq, e.eventId];
const bindingOrder = (e: PageEvent): Order => [BEST_FIRST.indexOf(e.binding.status), ...orderOf(e)];
function compare(a: Order, b: Order): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

// ── While events arrive ─────────────────────────────────────────────────────────────────────────

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface LabelerOptions {
  /** How long a request may wait for its page event. Default 30 minutes. */
  waitMs?: number;
  /** How long labels can still change. Later events are counted in `stats.late`. Default 48 hours. */
  keepMs?: number;
  /** Most requests and most page views kept in memory. Those with a label are let go first. Default 100,000. */
  maxTracked?: number;
  /**
   * Most views that count for one visitor and one visit token, before the rest are `suspect`. Everybody in
   * an office or behind a mobile network can look like one visitor, so keep it high. Default 1000.
   */
  maxPagesPerVisitor?: number;
  /** Your own check of `net.ip` against a vendor's current list. */
  recheck?: (event: RequestEvent) => "match" | "miss" | undefined;
  /**
   * A missing page event means something only on sites where at least this share of browser requests that
   * got a token has one, over 24 hours and 20 requests. Default 0.2.
   */
  minBeaconShare?: number;
}

/**
 * Store updates by `kind` and `id`: a newer one replaces the older one. The client address is never included.
 *
 * `referral` is the AI product that sent this visitor, from the page event or else from its request. It is left
 * out for programs, and for a page that is loaded again. To count arrivals, count the updates of kind `page`.
 */
export type LabelUpdate =
  | { kind: "request"; id: string; state: LabelState; label: Label; referral?: Referral; event: RequestEvent }
  | { kind: "page"; id: string; state: LabelState; label: PageLabel; referral?: Referral; event: PageEvent };

/** `provisional`: may still get its page event. `revised`: final, and then more became known. */
export type LabelState = "provisional" | "final" | "revised";

/**
 * Joins events in the memory of one process, so one labeler has to see all events of a site. With several
 * processes, send each site to one of them, or store the events and use `labelEvents`.
 */
export interface Labeler {
  /** Takes in events, in any order. Returns the labels that became final or changed. */
  add(events: readonly TelemetryEvent[], nowMs?: number): LabelUpdate[];
  /** Call every minute or so. Returns requests that have waited long enough, and forgets old ones. */
  sweep(nowMs?: number): LabelUpdate[];
  /** Everything in memory, provisional labels included. Save it before the process ends, or waiting requests get no label. */
  current(): LabelUpdate[];
  /** `ignored` counts what is not a complete version 3 event. */
  readonly stats: { requests: number; pages: number; late: number; ignored: number };
}

interface Tracked<E> {
  event: E;
  at: number;
  told?: string;
}
interface TrackedRequest extends Tracked<RequestEvent> {
  recheck?: "match" | "miss";
  replayed?: boolean;
}
interface TrackedPage extends Tracked<PageEvent> {
  /** Place of the snapshot that the binding came from. */
  boundAt: Order;
  /** Key of the token whose tally it is part of. */
  token?: string;
  /** Key of the visitor whose views it is one of. */
  visitor?: string;
  crowded?: boolean;
}
interface Token extends Tally {
  request?: string;
  pages: Set<string>;
}

/** Has everything the rules read. A receiver may get events from anybody who has its address. */
function isEvent(e: TelemetryEvent | null | undefined): e is TelemetryEvent {
  const isText = (v: unknown) => typeof v === "string" && v !== "";
  if (typeof e !== "object" || e === null || e.v !== 3 || !(Date.parse(e.ts) >= 0) || !isText(e.site) || !isText(e.eventId) || !e.net) return false;
  if (e.kind === "page") return isText(e.page?.instance) && Number.isInteger(e.page.seq) && BEST_FIRST.includes(e.binding?.status);
  return e.kind === "request" && isText(e.client?.kind) && isText(e.request?.outcome) && e.identity !== undefined && (!e.identity || Boolean(e.identity.edgeCheck));
}

export function createLabeler(options: LabelerOptions = {}): Labeler {
  const { waitMs = 30 * MINUTE, keepMs = 48 * HOUR, maxTracked = 100_000, maxPagesPerVisitor = 1000, minBeaconShare = 0.2 } = options;
  const requests = new Map<string, TrackedRequest>();
  const pages = new Map<string, TrackedPage>();
  const tokens = new Map<string, Token>();
  /** The page views of one visitor with one token, oldest first. */
  const visitors = new Map<string, Order[]>();
  /** Who used a signature's nonce first. */
  const nonces = new Map<string, { id: string; eventId: string; at: number; expires: number }>();
  const working = new Set<string>();
  let late = 0;
  let ignored = 0;

  const recheck = (event: RequestEvent) => {
    try {
      return event.identity?.verifiable ? options.recheck?.(event) : undefined;
    } catch {
      return undefined; // No answer is not an accusation.
    }
  };
  const requestKey = (site: string, id: string) => `${site} ${id}`;
  const tokenKey = (site: string, id: string | null | undefined) => (id ? `${site} ${id}` : undefined);
  const tokenOf = (key: string): Token => {
    let token = tokens.get(key);
    if (!token) tokens.set(key, (token = { ...newTally(), pages: new Set() }));
    return token;
  };
  const isShared = (key: string | undefined) => (tokens.get(key ?? "")?.loads ?? 0) > 1;

  function describe(id: string, item: TrackedRequest | TrackedPage): LabelUpdate {
    const state: LabelState = item.told === undefined ? "provisional" : "final";
    if ("boundAt" in item) {
      const { event } = item;
      const request = requests.get(tokens.get(item.token ?? "")?.request ?? "");
      const context: PageContext = { request: request?.event, recheck: request?.recheck, replayed: request?.replayed, crowded: item.crowded, shared: isShared(item.token) };
      const result = labelPage(event, context);
      // Some sites clean their address before the script runs. The request of the same visitor still had it.
      const hasOwnRequest = event.binding.status === "ok" && event.binding.sameClient === true && !context.shared && isLanding(event.page);
      const referral = event.referral ?? (hasOwnRequest ? request?.event.referral : undefined);
      return { kind: "page", id, state, label: result, ...(referral && !isProgram(result) ? { referral } : {}), event };
    }
    const { event } = item;
    const { ip: _, ...net } = event.net;
    const context: RequestContext = { recheck: item.recheck, replayed: item.replayed, beaconWorks: working.has(event.site) };
    const tally = tokens.get(tokenKey(event.site, event.tokenId) ?? "") ?? newTally();
    const result = decideRequest(event, context, tally);
    const isRepeat = tally.own.again + tally.unchecked.again > 0 && tally.own.opened + tally.unchecked.opened === 0;
    return { kind: "request", id: event.eventId, state, label: result, ...(event.referral && !isRepeat && !isProgram(result) ? { referral: event.referral } : {}), event: { ...event, net } };
  }

  /** Reports a label if it is new or different from the one reported before. */
  function tell(id: string, item: TrackedRequest | TrackedPage, out: Map<string, LabelUpdate>): void {
    const update = describe(id, item);
    const now = JSON.stringify([update.label, update.referral, update.kind === "page" ? update.event.page : 0]);
    if (now === item.told) return;
    update.state = item.told === undefined ? "final" : "revised";
    item.told = now;
    out.set(`${update.kind} ${id}`, update);
  }

  const undecided = (l: Label) => l.label === "unknown" || l.label === "browser_no_page_event";

  /** Puts a view among those of its visitor, or takes it out. The first ones count, so another view may change sides. */
  function seat(id: string, item: TrackedPage, arrives: boolean, changed: Set<string>): void {
    if (!item.visitor) return;
    let views = visitors.get(item.visitor);
    if (!views) {
      if (!arrives) return;
      visitors.set(item.visitor, (views = []));
    }
    const own: Order = [item.at, id];
    let from = 0;
    for (let to = views.length; from < to; ) {
      const middle = (from + to) >> 1;
      if (compare(views[middle]!, own) < 0) from = middle + 1;
      else to = middle;
    }
    if (arrives) views.splice(from, 0, own);
    else if (views[from]?.[1] === id) views.splice(from, 1);
    else return;
    if (views.length === 0) visitors.delete(item.visitor);
    const crosses = from < maxPagesPerVisitor ? views[arrives ? maxPagesPerVisitor : maxPagesPerVisitor - 1] : undefined;
    const other = crosses && pages.get(crosses[1] as string);
    if (other) {
      other.crowded = arrives;
      changed.add(crosses[1] as string);
    }
    item.crowded = arrives && from >= maxPagesPerVisitor;
  }

  function addPage(event: PageEvent, at: number, changed: Set<string>, touched: Set<string>): void {
    const id = `${event.site} ${event.page.instance}`;
    const known = pages.get(id);
    const item: TrackedPage = known ?? { event, at, boundAt: bindingOrder(event) };
    const wasShared = new Map([[item.token, isShared(item.token)]]);
    const old = { token: item.token, visitor: item.visitor, at: item.at };
    if (known) {
      if (known.token) weigh(tokenOf(known.token), known.event, -1);
      const merged = mergePages(known.event, event);
      const boundAt = bindingOrder(event);
      const earlier = compare(boundAt, known.boundAt) < 0;
      merged.binding = earlier ? joinBindings(event.binding, known.event.binding) : joinBindings(known.event.binding, event.binding);
      if (earlier) item.boundAt = boundAt;
      item.event = merged;
    } else pages.set(id, item);

    const { binding, net, page, site } = item.event;
    const { status, tokenId } = binding;
    item.token = status === "ok" ? tokenKey(site, tokenId) : undefined;
    // An expired token comes without its id, so the page stands for it.
    const visitor = net.visitorKey && (status === "ok" || status === "expired") ? `${site} ${net.visitorKey} ${tokenId ?? page.path}` : undefined;
    if (!wasShared.has(item.token)) wasShared.set(item.token, isShared(item.token));
    if (!known || old.visitor !== visitor || old.at !== Math.min(item.at, at)) {
      if (known) seat(id, item, false, changed);
      item.visitor = visitor;
      item.at = Math.min(item.at, at);
      seat(id, item, true, changed);
    }
    if (old.token !== item.token) tokens.get(old.token ?? "")?.pages.delete(id);
    if (item.token) {
      const token = tokenOf(item.token);
      token.pages.add(id);
      weigh(token, item.event, 1);
    }
    changed.add(id);
    for (const [key, before] of wasShared) {
      const token = tokens.get(key ?? "");
      if (!token) continue;
      if (token.request) touched.add(token.request);
      if (isShared(key) !== before) for (const other of token.pages) changed.add(other);
    }
  }

  function addRequest(event: RequestEvent, at: number, changed: Set<string>, touched: Set<string>): void {
    const reqKey = requestKey(event.site, event.eventId);
    if (requests.has(reqKey)) return;
    const item: TrackedRequest = { event, at, recheck: recheck(event) };
    const pagesOf = (e: RequestEvent) => tokens.get(tokenKey(e.site, e.tokenId) ?? "")?.pages ?? [];
    const { signature } = event;
    if (signature?.outcome === "verified" && signature.nonce) {
      const nonce = `${signature.authority} ${signature.keyThumbprint} ${signature.nonce}`;
      const first = nonces.get(nonce);
      if (first && first.id !== reqKey && (first.at < at || (first.at === at && first.eventId < event.eventId))) item.replayed = true;
      else {
        // Events arrive in any order, so the one taken for the original may turn out to be the copy.
        const copy = first && first.id !== reqKey ? requests.get(first.id) : undefined;
        if (copy) {
          copy.replayed = true;
          touched.add(first!.id);
          for (const id of pagesOf(copy.event)) changed.add(id);
        }
        nonces.set(nonce, { id: reqKey, eventId: event.eventId, at, expires: (signature.expires ?? 0) * 1000 });
      }
    }
    requests.set(reqKey, item);
    const key = tokenKey(event.site, event.tokenId);
    if (key) {
      tokenOf(key).request = reqKey;
      for (const id of pagesOf(event)) changed.add(id); // Page events can overtake the request.
    }
    touched.add(reqKey);
  }

  function forgetRequest(id: string, item: TrackedRequest): void {
    requests.delete(id);
    const key = tokenKey(item.event.site, item.event.tokenId);
    const token = key ? tokens.get(key) : undefined;
    if (token?.request === id) {
      token.request = undefined;
      if (token.pages.size === 0) tokens.delete(key!);
    }
  }

  function forgetPage(id: string, item: TrackedPage, changed?: Set<string>): void {
    pages.delete(id);
    if (item.token) {
      const token = tokens.get(item.token);
      if (token) {
        token.pages.delete(id);
        if (token.pages.size === 0 && !(token.request && requests.has(token.request))) tokens.delete(item.token);
      }
    }
    if (item.visitor) seat(id, item, false, changed ?? new Set());
  }

  /** Lets go of a tenth at a time, so that the search for old ones does not happen for every event. */
  function trim(out: Map<string, LabelUpdate>): void {
    const target = Math.floor(maxTracked * 0.9);
    if (requests.size > maxTracked) {
      // A flood must not decide about visitors whose page event is still on its way.
      for (const waiting of [false, true]) {
        for (const [id, item] of requests) {
          if (requests.size <= target) break;
          if ((item.told === undefined) !== waiting) continue;
          if (waiting) tell(id, item, out);
          forgetRequest(id, item);
        }
      }
    }
    if (pages.size > maxTracked) {
      for (const [id, item] of pages) {
        if (pages.size <= target) break;
        forgetPage(id, item);
      }
    }
    if (tokens.size > maxTracked) {
      for (const [key, token] of tokens) {
        if (tokens.size <= maxTracked) break;
        if (token.pages.size === 0 && !(token.request && requests.has(token.request))) tokens.delete(key);
      }
    }
    if (visitors.size > maxTracked) {
      for (const [key, views] of visitors) {
        if (visitors.size <= maxTracked) break;
        for (const [, pageId] of [...views]) {
          const item = pages.get(pageId as string);
          if (item) forgetPage(pageId as string, item);
        }
        visitors.delete(key);
      }
    }
    if (nonces.size > maxTracked) {
      for (const key of nonces.keys()) {
        if (nonces.size <= maxTracked) break;
        nonces.delete(key);
      }
    }
  }

  return {
    add(events, nowMs = Date.now()) {
      const out = new Map<string, LabelUpdate>();
      const changed = new Set<string>();
      const touched = new Set<string>();
      for (const event of events) {
        if (!isEvent(event)) {
          ignored++;
          continue;
        }
        const at = Date.parse(event.ts);
        if (Number.isFinite(keepMs) && at < nowMs - keepMs) late++;
        else if (event.kind === "page") addPage(event, at, changed, touched);
        else addRequest(event, at, changed, touched);
      }
      for (const id of touched) {
        const item = requests.get(id);
        if (!item) continue;
        if (item.told !== undefined) {
          tell(id, item, out);
          continue;
        }
        const tally = tokens.get(tokenKey(item.event.site, item.event.tokenId) ?? "");
        const hasPages = tally ? tally.own.views + tally.unchecked.views + tally.others.views > 0 : false;
        if (hasPages || !undecided(describe(id, item).label)) tell(id, item, out);
      }
      for (const id of changed) if (pages.has(id)) tell(id, pages.get(id)!, out);
      trim(out);
      return [...out.values()];
    },

    sweep(nowMs = Date.now()) {
      const out = new Map<string, LabelUpdate>();
      const share = new Map<string, { asked: number; seen: number }>();
      for (const { event, at } of requests.values()) {
        if (!expectsPageEvent(event) || event.identity || at > nowMs - waitMs || (Number.isFinite(nowMs) && at < nowMs - 24 * HOUR)) continue;
        const count = share.get(event.site) ?? { asked: 0, seen: 0 };
        share.set(event.site, count);
        count.asked++;
        const { own, unchecked, others } = tokens.get(tokenKey(event.site, event.tokenId)!) ?? newTally();
        if (own.views + unchecked.views + others.views > 0) count.seen++;
      }
      const started = new Set<string>();
      // A quiet night does not undo what a busy day has shown, so fewer than 20 requests change nothing.
      for (const [site, { asked, seen }] of share) {
        if (asked < 20) continue;
        if (seen / asked < minBeaconShare) working.delete(site);
        else if (!working.has(site)) {
          working.add(site);
          started.add(site);
        }
      }
      for (const [id, item] of requests) {
        const due = !(item.at > nowMs - waitMs);
        if (due && (item.told === undefined || started.has(item.event.site))) tell(id, item, out);
      }

      if (Number.isFinite(keepMs)) {
        const limit = nowMs - keepMs;
        for (const [id, item] of requests) if (item.at < limit) forgetRequest(id, item);
        for (const [id, item] of pages) if (item.at < limit) forgetPage(id, item);
        for (const [key, { request, pages: views }] of tokens) if (views.size === 0 && !(request && requests.has(request))) tokens.delete(key);
        for (const [key, views] of visitors) {
          const left = views.filter(([at]) => !((at as number) < limit));
          if (left.length === 0) visitors.delete(key);
          else if (left.length < views.length) visitors.set(key, left);
        }
        if (working.size > 0) {
          const activeSites = new Set<string>();
          for (const { event } of requests.values()) activeSites.add(event.site);
          for (const site of working) if (!activeSites.has(site)) working.delete(site);
        }
      }
      for (const [nonce, { expires }] of nonces) if (expires < nowMs - HOUR) nonces.delete(nonce);
      return [...out.values()];
    },

    current: () => [...[...requests].map(([id, item]) => describe(id, item)), ...[...pages].map(([id, item]) => describe(id, item))],

    get stats() {
      return { requests: requests.size, pages: pages.size, late, ignored };
    },
  };
}

/** Labels a complete set of events, for example `text.trim().split("\n").map(JSON.parse)`. Nothing is left provisional. */
export function labelEvents(events: readonly TelemetryEvent[], options: Pick<LabelerOptions, "recheck" | "minBeaconShare" | "maxPagesPerVisitor"> = {}): LabelUpdate[] {
  const labeler = createLabeler({ ...options, waitMs: 0, keepMs: Infinity, maxTracked: Infinity });
  labeler.add(events, 0);
  labeler.sweep(Infinity);
  return labeler.current();
}

/**
 * Wraps your function that stores labels. What it could not store is kept and tried first the next time, so
 * a database that is away for a minute costs nothing.
 *
 * ```ts
 * const store = createSaver((updates) => database.upsert(updates));
 * await store(labeler.add(events)); // Rejects when saving failed. Answer 500 then, and the sender tries again.
 * ```
 */
export function createSaver(save: (updates: LabelUpdate[]) => unknown): (updates: readonly LabelUpdate[]) => Promise<void> {
  const unsaved = new Map<string, LabelUpdate>();
  let last: Promise<void> = Promise.resolve();
  const run = async () => {
    const batch = [...unsaved];
    if (batch.length === 0) return;
    await save(batch.map(([, update]) => update));
    for (const [key, update] of batch) if (unsaved.get(key) === update) unsaved.delete(key); // Unless a newer one came meanwhile.
  };
  return (updates) => {
    for (const update of updates) unsaved.set(`${update.kind} ${update.id}`, update);
    return (last = last.then(run, run)); // One at a time, so that an older label never replaces a newer one.
  };
}
