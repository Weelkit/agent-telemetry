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
  evidenceUrl?: string;
  checkedAt?: string;
}

interface CompiledBotRule extends BotRegistryEntry {
  regex: RegExp;
}

export const REGISTRY_VERSION: string = registryJson.version;

export const BOT_REGISTRY: readonly BotRegistryEntry[] = registryJson.bots as BotRegistryEntry[];
export const FEEDS: ReadonlyMap<string, FeedEntry> = new Map(Object.entries(registryJson.feeds as Record<string, FeedEntry>));
export const SIGNER_ALLOWLIST: readonly SignerEntry[] = registryJson.signers as SignerEntry[];
export const AI_REFERRER_HOSTS: ReadonlyMap<string, string> = new Map(Object.entries(registryJson.aiReferrerHosts));
const AI_REFERRER_APPS: ReadonlyMap<string, string> = new Map(Object.entries(registryJson.aiReferrerApps));
export const AI_UTM_TOKENS: ReadonlyMap<string, string> = new Map(Object.entries(registryJson.aiUtmTokens));
const CLOUDFLARE_CATEGORIES: ReadonlyMap<string, BotActor> = new Map(
  Object.entries(registryJson.cloudflareVerifiedCategories as Record<string, BotActor>),
);
export const DEFAULT_IP_SNAPSHOT: IpSnapshotData = ipSnapshotJson;

const UA_RULES = BOT_REGISTRY.filter((b) => !b.robotsOnly).map((entry) => ({ entry, regex: new RegExp(entry.pattern, "i") }));

let defaultMatcher: IpSnapshotMatcher | undefined;

/** The bundled lists are immutable, so one matcher serves every request in the process. */
export function createSnapshotMatcher(custom?: Record<string, string[]>): IpSnapshotMatcher {
  if (!custom || Object.keys(custom).length === 0) return (defaultMatcher ??= new IpSnapshotMatcher(DEFAULT_IP_SNAPSHOT));
  for (const [id, cidrs] of Object.entries(custom)) {
    const { v4, v6 } = compileCidrs(cidrs);
    if (v4.length + v6.length === 0) warnOnce(`custom-ranges:${id}`, `customIpRanges["${id}"] contains no usable address range.`);
  }
  return new IpSnapshotMatcher(DEFAULT_IP_SNAPSHOT, custom);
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
  const self = SELF_NAMED_BOT_RE.exec(userAgent.slice(0, 1024).replace(DEVICE_RE, " "));
  return self ? { name: self[0], pattern: "", operator: "unknown", actor: "other_bot", source: "" } : null;
}

/** What browsers, their engines and the systems below them call themselves. */
const BROWSER_PRODUCT_RE =
  /^(?:Mozilla|AppleWebKit|KHTML|Gecko|Version|Mobile|Safari|Chrome|Chromium|Edge?|EdgA|OPR|OPT|OPiOS|Opera|Presto|Firefox|Focus|Klar|Trident|SamsungBrowser|Silk|Vivaldi|YaBrowser|Yowser|YaApp_\w+|YaSearchBrowser|UCBrowser|Whale|DuckDuckGo|Ddg|Brave|Ecosia|GSA|MiuiBrowser|HuaweiBrowser|HeyTapBrowser|VivoBrowser|MQQBrowser|Konqueror|Epiphany|SeaMonkey|PaleMoon|Goanna|Waterfox|Ubuntu|Fedora|Build|Dalvik|CFNetwork|Darwin|\w+iOS)$/i;

/**
 * The first product in a User-Agent that is not a browser's, with its major version: `Agent-NovaAct/0`. Many
 * agents drive an ordinary browser and only add their name at the end. So do apps that show web pages.
 */
export function unknownProductOf(userAgent: string): string | undefined {
  const text = userAgent.slice(0, 1024).replace(/\([^()]*\)/g, " ");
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
  const matches = (s: SignerEntry) => s.agentUrls.some((u) => u === agentUrl || normalizeAgentUrl(u) === agentUrl) || s.directoryUrl === agentUrl;
  return SIGNER_ALLOWLIST.find(matches) ?? extra.find(matches) ?? null;
}

/** Finds a registry entry by exact name, for names a platform reports about a bot it verified. */
export function findBotByName(name: string): BotRegistryEntry | null {
  const key = name.trim().toLowerCase();
  return BOT_REGISTRY.find((b) => b.name.toLowerCase() === key) ?? null;
}

/** Maps a Cloudflare verified-bot category. New categories become `other_bot`. */
export function mapCloudflareVerifiedCategory(category?: string): BotActor {
  return CLOUDFLARE_CATEGORIES.get(category?.trim().toLowerCase() ?? "") ?? "other_bot";
}

const stripWww = (host: string) => host.toLowerCase().replace(/^www\./, "");

/**
 * Finds the AI product a visit came from. Hosts match exactly: `help.openai.com` is a support page,
 * not an AI answer. Outside the UK, Google gives no way to tell AI Overviews from normal results.
 *
 * People copy links together with their `utm_source`. So a marker in the address counts only when no other
 * site is known to have sent the visitor.
 */
export function detectAiReferral(referrer: string | null | undefined, rawUrl: string | URL, siteHost?: string): Referral | null {
  let from = "";
  try {
    const ref = new URL(referrer ?? "");
    from = stripWww(ref.hostname);
    const source = ref.protocol === "android-app:" ? AI_REFERRER_APPS.get(from) : AI_REFERRER_HOSTS.get(from);
    if (siteHost && from === stripWww(siteHost.replace(/:\d+$/, ""))) return null; // A page of this site.
    if (source) return { source, via: "referrer" };
  } catch {
    // No referrer.
  }
  try {
    const { searchParams } = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
    // Google adds this one itself, to links on its own result pages.
    if (searchParams.get("googsrc") === "ai-uk" && (from === "" || /^(?:[\w-]+\.)*google(?:\.[a-z]{2,3}){1,2}$/.test(from))) return { source: "google_ai", via: "marker" };
    const source = from === "" ? AI_UTM_TOKENS.get(searchParams.get("utm_source")?.trim().toLowerCase() ?? "") : undefined;
    return source ? { source, via: "utm" } : null;
  } catch {
    return null;
  }
}
