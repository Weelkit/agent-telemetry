/**
 * Bots, signers, address lists and AI referral sources, loaded from `src/data/`.
 *
 * - `robotsOnly` tokens such as Google-Extended never appear in a User-Agent, so they never match one.
 * - Every lookup by request-controlled text goes through a `Map`. A plain object would answer for
 *   `__proto__` and `constructor`.
 */

import registryJson from "./data/registry.json";
import ipSnapshotJson from "./data/ip-snapshot.json";
import { compileCidrs, IpSnapshotMatcher, type IpSnapshotData } from "./cidr";
import { warnOnce } from "./detached";
import { redactPath } from "./redact";
import type { AgentClass, Referral } from "./schema";

/** What a registered bot does. */
export type BotActor = AgentClass;

export interface FeedEntry {
  url: string;
  /** Service to read from an Anthropic SAIL file. */
  sailService?: string;
  /** `text`: one address range per line. Default: Google's JSON shape, which most vendors use. */
  format?: "text";
  /**
   * `stated`: the operator says in so many words that every request comes from this list. Only such a list
   * can expose an impostor. `partial`: anything less. An address on it confirms the bot, and one that is
   * missing proves nothing.
   */
  completeness: "stated" | "partial";
  /** Only for `stated` lists: an older copy may still confirm a bot, but may not accuse one. */
  mismatchMaxAgeHours?: number;
  evidenceUrl: string;
}

export interface BotRegistryEntry {
  name: string;
  /** Regular expression source, matched against the User-Agent without case. */
  pattern: string;
  operator: string;
  actor: BotActor;
  robotsOnly?: boolean;
  /** Key into `FEEDS`. */
  feedId?: string;
  rdnsSuffixes?: string[];
  /** Page or file that shows the User-Agent and what the bot does. */
  source: string;
  note?: string;
}

/** One signer whose Web Bot Auth keys we accept. Bundled entries are checked against the vendor's own documentation. */
export interface SignerEntry {
  id: string;
  name: string;
  operator: string;
  actor: BotActor;
  /** Exact `Signature-Agent` URLs this signer sends. No host or prefix matching. */
  agentUrls: string[];
  /** The one URL its keys are fetched from. Never taken from the request. */
  directoryUrl: string;
  /** How `keyid` names a key: its RFC 7638 thumbprint, or the directory's own `kid` label. */
  kidMode: "thumbprint" | "label" | "absent";
  /** The signer hosts browsers for many customers: a signature proves the platform, not who is behind it. */
  platformSigner?: boolean;
  /** What platforms call this agent when they verified it. */
  platformNames?: string[];
  evidenceUrl?: string;
  checkedAt?: string;
}

export type KnownBot = Pick<BotRegistryEntry, "name" | "operator" | "actor" | "feedId" | "rdnsSuffixes">;

export const REGISTRY_VERSION: string = registryJson.version;

export const BOT_REGISTRY: readonly BotRegistryEntry[] = registryJson.bots as BotRegistryEntry[];
export const FEEDS: ReadonlyMap<string, FeedEntry> = new Map(Object.entries(registryJson.feeds as Record<string, FeedEntry>));
export const SIGNER_ALLOWLIST: readonly SignerEntry[] = registryJson.signers as SignerEntry[];
export const AI_REFERRER_HOSTS: ReadonlyMap<string, string> = new Map(Object.entries(registryJson.aiReferrerHosts));
const AI_REFERRER_APPS: ReadonlyMap<string, string> = new Map(Object.entries(registryJson.aiReferrerApps));
export const AI_UTM_TOKENS: ReadonlyMap<string, string> = new Map(Object.entries(registryJson.aiUtmTokens));
/** The groups of Cloudflare, `AI Assistant`, and of Vercel, `ai_assistant`. */
const VERIFIED_CATEGORIES: ReadonlyMap<string, BotActor> = new Map(Object.entries(registryJson.verifiedCategories as Record<string, BotActor>));
export const DEFAULT_IP_SNAPSHOT: IpSnapshotData = ipSnapshotJson;

const UA_RULES = BOT_REGISTRY.filter((b) => !b.robotsOnly).map((entry) => ({ entry, regex: new RegExp(entry.pattern, "i") }));

let defaultMatcher: IpSnapshotMatcher | undefined;

/** One set of lists serves every request in the process. */
export function createSnapshotMatcher(custom?: Record<string, string[]>): IpSnapshotMatcher {
  defaultMatcher ??= new IpSnapshotMatcher(DEFAULT_IP_SNAPSHOT);
  if (!custom || Object.keys(custom).length === 0) return defaultMatcher;
  for (const [id, cidrs] of Object.entries(custom)) {
    const { v4, v6 } = compileCidrs(cidrs);
    if (v4.length + v6.length === 0) warnOnce(`custom-ranges:${id}`, `customIpRanges["${id}"] contains no usable address range.`);
  }
  return defaultMatcher.with(custom);
}

/** Programs that name themselves a bot. A trailing letter ("robotics", "bottom") is not a match. */
const SELF_NAMED_BOT_RE = /[\w.-]{0,40}(?:(?<!cu)bot|crawler|spider)(?![a-z]|-extended)/i;

/**
 * The parts of a User-Agent that name the phone and not the program: `(Linux; Android 13; M bot 60)`,
 * Instagram's `Android (29/10; …; M bot 60; …)` and Facebook's `[FBAN/…;FBDV/…]`. Phones are called "M bot 60",
 * "Spider 8" and "XBot Junior". A comment that says who is asking has a web address or `compatible` in it.
 */
const DEVICE_RE = /\((?=[^()]*\bAndroid\b)(?![^()]*(?:compatible|https?:|www\.|@))(?:[^()]|\([^()]*\))*\)|\bAndroid \([^()]*\)|\[FB[^\]]*\]/gi;

/** Finds who the User-Agent claims to be: a known bot, or any program that calls itself one. */
export function matchDeclaredBot(userAgent: string): BotRegistryEntry | null {
  if (!userAgent) return null;
  for (const { entry, regex } of UA_RULES) if (regex.test(userAgent)) return entry;
  const cleaned = userAgent
    .slice(0, 1024)
    .replace(DEVICE_RE, " ")
    .replace(/@[\w.-]+/g, " ")
    .replace(/\blike\s+[\w.-]+(?:\/[\w.-]+)?/gi, " ");
  const self = SELF_NAMED_BOT_RE.exec(cleaned);
  return self ? { name: self[0], pattern: "", operator: "unknown", actor: "other_bot", source: "" } : null;
}

/** What browsers, their engines and the systems below them call themselves. */
const BROWSER_PRODUCT_RE =
  /^(?:Mozilla|AppleWebKit|KHTML|Gecko|Version|Mobile|Safari|Chrome|Chromium|Edg(?:e|A|W)?|OPR|OPT|OPiOS|Opera|Presto|Firefox|Focus|Klar|Trident|SamsungBrowser|Silk|Vivaldi|YaBrowser|Yowser|YaApp_\w+|YaSearchBrowser|UCBrowser|Whale|DuckDuckGo|Ddg|Brave|Ecosia|GSA|MiuiBrowser|HuaweiBrowser|HeyTapBrowser|VivoBrowser|MQQBrowser|Konqueror|Epiphany|SeaMonkey|PaleMoon|Goanna|Waterfox|Iceweasel|LibreWolf|Orion|Lynx|w3m|E?Links|edbrowse|Dillo|NetSurf|Emacs|WebAppManager|Electron|Ubuntu|Fedora|Build|Dalvik|CFNetwork|Darwin|\w+iOS)$/i;

/**
 * The first product in a User-Agent that is not a browser's, with its major version: `Agent-NovaAct/0`. Many
 * agents drive an ordinary browser and only add their name at the end. So do apps that show web pages.
 */
export function unknownProductOf(userAgent: string): string | undefined {
  let text = userAgent.slice(0, 1024);
  for (let i = 0; i < 4; i++) {
    const next = text.replace(/\([^()]*\)/g, " ");
    if (next === text) break;
    text = next;
  }
  for (const [, name, major] of text.matchAll(/(?:^|\s)([a-z][\w.-]{1,39})\/v?(\d{1,6})/gi)) {
    // A serial number is nobody's business.
    if (!BROWSER_PRODUCT_RE.test(name!) && redactPath(`/${name}`) === `/${name}`) return `${name}/${major}`;
  }
  return undefined;
}

/** Normalizes a `Signature-Agent` URL. Only https is accepted; the query is not part of the identity. */
export function normalizeAgentUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return `https://${u.host.toLowerCase()}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return null;
  }
}

/** Finds a signer by its normalized `Signature-Agent` URL, or by its key-directory URL. */
export function findSigner(agentUrl: string, extra: readonly SignerEntry[] = []): SignerEntry | null {
  const norm = normalizeAgentUrl(agentUrl) ?? agentUrl;
  const matches = (s: SignerEntry) =>
    s.agentUrls.some((u) => u === norm || normalizeAgentUrl(u) === norm) ||
    s.directoryUrl === norm ||
    normalizeAgentUrl(s.directoryUrl) === norm;
  return SIGNER_ALLOWLIST.find(matches) ?? extra.find(matches) ?? null;
}

/** Finds a registry entry by exact name, for names a platform reports about a bot it verified. */
export function findBotByName(name: string): BotRegistryEntry | null {
  const key = name.trim().toLowerCase();
  return BOT_REGISTRY.find((b) => b.name.toLowerCase() === key) ?? null;
}

/** Finds who a platform means by the name of a bot that it verified. Some agents have no User-Agent of their own, only keys. */
export function findByPlatformName(name: string): KnownBot | null {
  const key = name.trim().toLowerCase();
  return findBotByName(name) ?? SIGNER_ALLOWLIST.find((s) => s.name.toLowerCase() === key || s.platformNames?.includes(key)) ?? null;
}

/**
 * Maps the group in which a platform puts a bot that it verified. Any other group becomes `other_bot`. So does
 * Vercel's `ai_crawler`: it also holds search crawlers and browsers for hire, which train nothing.
 */
export function mapVerifiedCategory(category?: string): BotActor {
  return VERIFIED_CATEGORIES.get(category?.trim().toLowerCase() ?? "") ?? "other_bot";
}

const stripWww = (host: string) => host.toLowerCase().replace(/^www\./, "");

/**
 * Parameters that a vendor adds to a link itself. The browser script sends them as these words, never with a value.
 *
 * - `googsrc=ai-uk`: a link in an AI answer of Google's UK search.
 * - `oppref`: the click id of an advertisement in ChatGPT.
 */
export type VendorMarker = "googsrc=ai-uk" | "oppref";

/** What is known about how a visitor got to a page. */
export interface Arrival {
  referrer?: string | null;
  utmSource?: string | null;
  marker?: VendorMarker;
}

const GOOGLE_RE = /^(?:(?:[\w-]+\.)*google(?:\.[a-z]{2,3}){1,2}|com\.google\.android\.googlequicksearchbox)$/;

/**
 * Finds the AI product a visit came from. Hosts match exactly: `help.openai.com` is a support page,
 * not an AI answer. Outside the UK, Google gives no way to tell AI Overviews from normal results.
 *
 * People copy links together with their `utm_source`. So a marker in the address counts only when no other
 * site is known to have sent the visitor.
 */
export function findReferral({ referrer, utmSource, marker }: Arrival, siteHost?: string): Referral | null {
  let from = "";
  try {
    const ref = new URL(referrer ?? "");
    from = stripWww(ref.hostname);
    if (siteHost && from === stripWww(siteHost.replace(/:\d+$/, ""))) return null; // A page of this site.
    // `*.` in the list stands for one name, as in a certificate.
    const source = ref.protocol === "android-app:" ? AI_REFERRER_APPS.get(from) : (AI_REFERRER_HOSTS.get(from) ?? AI_REFERRER_HOSTS.get(from.replace(/^[^.]+/, "*")));
    if (source) return { source, via: "referrer", ...(marker === "oppref" && source === "chatgpt" ? { paid: true as const } : {}) };
  } catch {
    // No referrer.
  }
  if (marker === "googsrc=ai-uk" && (from === "" || GOOGLE_RE.test(from))) return { source: "google_ai", via: "marker" };
  if (from !== "") return null;
  if (marker === "oppref") return { source: "chatgpt", via: "marker", paid: true };
  // Copilot writes `utm_source=copilot.com?form=…`.
  const source = AI_UTM_TOKENS.get((utmSource ?? "").split("?")[0]!.trim().toLowerCase());
  return source ? { source, via: "utm" } : null;
}

/** The same for the address of a request and its `Referer` header. */
export function detectAiReferral(referrer: string | null | undefined, rawUrl: string | URL, siteHost?: string): Referral | null {
  try {
    const { searchParams } = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
    const marker = searchParams.get("googsrc") === "ai-uk" ? "googsrc=ai-uk" : searchParams.get("oppref") ? "oppref" : undefined;
    return findReferral({ referrer, utmSource: searchParams.get("utm_source"), marker }, siteHost);
  } catch {
    return findReferral({ referrer }, siteHost);
  }
}
