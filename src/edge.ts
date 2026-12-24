/**
 * Readers that turn a platform's own data into an `EdgeVerdict`. Each reader documents which channel
 * it may be used on. A reader never copies anything from the User-Agent.
 */

import type { EdgeVerdict, TrustChannel } from "./types";

type HeaderFacts = Omit<EdgeVerdict, "platform" | "channel" | "vouched">;

/** The parts of Cloudflare's `request.cf` that we read. */
export interface CloudflareCf {
  country?: string;
  asn?: number;
  verifiedBotCategory?: string;
  botManagement?: {
    score?: number;
    verifiedBot?: boolean;
    signedAgent?: boolean;
    corporateProxy?: boolean;
    ja4?: string;
    jsDetection?: { passed?: boolean };
  };
}

const STRONG: ReadonlySet<TrustChannel> = new Set(["in_process", "mtls", "attested_header", "private_network", "shared_secret"]);

/** Only a strong channel, or one the operator vouches for, may verify an identity or report an impersonation. */
export function canVerifyIdentity(verdict: EdgeVerdict | undefined): boolean {
  return verdict !== undefined && (STRONG.has(verdict.channel) || verdict.vouched === true);
}

const score = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 99 ? Math.floor(v) : undefined; // 0 means "not computed"

function compact<T extends object>(o: T): T | undefined {
  const entries = Object.entries(o).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined;
}

/** Reads `request.cf`. It is a runtime object, so a client cannot write to it. */
export function cloudflareVerdict(cf: CloudflareCf | undefined, clientIp?: string): EdgeVerdict {
  const bm = cf?.botManagement;
  const category = cf?.verifiedBotCategory?.trim() || undefined;
  // The category is documented outside `botManagement`, so it can arrive on its own.
  const verified = bm?.signedAgent === true || bm?.verifiedBot === true || category !== undefined;
  return {
    platform: "cloudflare",
    channel: "in_process",
    ...compact({
      clientIp,
      asn: typeof cf?.asn === "number" ? cf.asn : undefined,
      country: cf?.country,
      ja4: bm?.ja4,
      bot: verified
        ? { status: "verified" as const, via: bm?.signedAgent ? ("signature" as const) : ("unspecified" as const), ...(category ? { category } : {}) }
        : undefined,
      automation: compact({
        score: score(bm?.score),
        corporateProxy: bm?.corporateProxy === true ? true : undefined,
        jsDetectionPassed: typeof bm?.jsDetection?.passed === "boolean" ? bm.jsDetection.passed : undefined,
      }),
    }),
  };
}

const number = (v: string | null): number | undefined => (v && /^\d{1,10}$/.test(v.trim()) ? Number(v) : undefined);

/**
 * The headers Cloudflare sends to an origin. `botHeaders`: also those that the managed transform "Add bot
 * protection headers" writes. Only for requests that are proven to come from your own Cloudflare zone.
 */
export function cloudflareHeaderFacts(headers: Headers, botHeaders = false): HeaderFacts {
  return (
    compact({
      clientIp: headers.get("cf-connecting-ip") ?? undefined,
      country: headers.get("cf-ipcountry") ?? undefined,
      ...(botHeaders && {
        ja4: headers.get("cf-ja4") ?? undefined,
        bot: headers.get("cf-verified-bot")?.toLowerCase() === "true" ? { status: "verified" as const, via: "unspecified" as const } : undefined,
        automation: compact({ score: score(number(headers.get("cf-bot-score"))) }),
      }),
    }) ?? {}
  );
}

/**
 * The `CloudFront-Viewer-*` headers, which an origin request policy has to turn on. AWS WAF's own labels
 * do not reach an origin by themselves. If you copy them into headers, block that prefix from clients and
 * read them with your own function.
 */
export function cloudfrontHeaderFacts(headers: Headers): HeaderFacts {
  // `ip:port`, also for IPv6, where the last group is the port.
  const address = headers.get("cloudfront-viewer-address")?.trim();
  return (
    compact({
      clientIp: address?.replace(/:\d{1,5}$/, ""),
      country: headers.get("cloudfront-viewer-country") ?? undefined,
      asn: number(headers.get("cloudfront-viewer-asn")),
      ja4: headers.get("cloudfront-viewer-ja4-fingerprint") ?? undefined,
    }) ?? {}
  );
}

/**
 * Reads Vercel's request headers. Use only when running on Vercel. `trustBotHeaders` must stay off
 * unless this is a Priority project: elsewhere a client's own `x-vercel-bot-*` may reach the app.
 */
export function vercelVerdict(headers: Headers, trustBotHeaders: boolean): EdgeVerdict {
  const get = (name: string) => headers.get(name)?.trim() || undefined;
  const base: EdgeVerdict = {
    platform: "vercel",
    channel: "platform_header",
    ...compact({ clientIp: get("x-real-ip"), country: get("x-vercel-ip-country") }),
  };
  if (!trustBotHeaders) return base;

  const status = get("x-vercel-bot-status")?.toLowerCase();
  const category = get("x-vercel-bot-category")?.toLowerCase();
  const verified = status === "verified" || get("x-vercel-verified-bot") === "true";
  const claimed = get("x-vercel-claimed-bot-name");
  const name = verified ? get("x-vercel-bot-name") : (claimed ?? get("x-vercel-bot-name"));
  const bot: EdgeVerdict["bot"] | undefined =
    verified || status === "impersonation" || name || category
      ? {
          status: verified ? "verified" : status === "impersonation" ? "impersonation" : name ? "claimed" : "unverified",
          ...compact({ name, category }),
        }
      : undefined;
  return {
    ...base,
    vouched: true,
    ...(bot ? { bot } : {}),
    ...(category ? { automation: { class: category } } : {}),
  };
}
