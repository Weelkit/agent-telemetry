/**
 * Options and internal shapes. The event format itself is in `schema.ts`, generated from
 * `schema/telemetry-v3.schema.json`.
 */

import type { EdgeTrust } from "./edge-trust";
import type { SignerEntry } from "./registry";
import type { EdgeVerdict, Env, EvidenceCode, RequestEvent, SignatureEvidence, Surface, TelemetryEvent } from "./schema";

export type * from "./schema";

/**
 * Trusted platform-provided metadata passed strictly by platform adapters.
 * Core classification NEVER sniffs platform headers directly from untrusted Request headers.
 */
export interface TrustedPlatformContext {
  platform: "cloudflare" | "vercel" | "astro" | "hono" | "node" | "generic";
  /** Client IP from the platform's trusted source ONLY (never spoofable X-Forwarded-For by default). */
  clientIp?: string;
  /**
   * True when the client could have chosen `clientIp` itself (for example Astro 5 on Node, which
   * repeats `X-Forwarded-For`). Such an address is never identity evidence and never leaves the edge.
   */
  clientIpUnproven?: boolean;
  country?: string;
  asn?: number;
  /** What the edge platform in front of (or around) this runtime said about the request. */
  edge?: EdgeVerdict;
  /** Optional waitUntil hook for off-path key cache refresh and event delivery. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** This process keeps running after the response, although it has a `waitUntil`. Then deliveries are shared. */
  longLived?: true;
}

export interface WebBotAuthCheckResult {
  /** False when the request carried no signature headers at all. */
  present: boolean;
  evidence?: SignatureEvidence;
  /** The allowlisted signer the request names. Its identity is proven only if `outcome` is `verified`. */
  signer?: SignerEntry;
}

/** Where events go. Throw a `DeliveryError` with `retryable: true` to have a batch sent again. */
export interface TelemetrySink {
  send(events: TelemetryEvent[]): Promise<void>;
}

/** Settings that can also come from the environment, looked up one by one. */
export interface EnvBag {
  WEELKIT_SITE?: string;
  WEELKIT_SITE_SECRET?: string;
  /** Comma-separated public hosts, for example `shop.example,www.shop.example`. */
  WEELKIT_PUBLIC_HOSTS?: string;
  WEELKIT_ENDPOINT?: string;
  WEELKIT_INGEST_KEY?: string;
  WEELKIT_ENV?: string;
  WEELKIT_DEBUG?: string;
}

export interface ObserverOptions {
  /** Name of the site in every event. Default: the host of the request. */
  site?: string;
  /** Production, preview or development. Default: read from the platform, and `development` on localhost. */
  env?: Env;
  /**
   * Your own random secret, at least 32 bytes (`openssl rand -hex 32`). Turns on visit tokens and
   * visitor keys. It never leaves your server.
   */
  siteSecret?: string;
  /** Site secrets used before this one. Pages that were served with them still count. Remove them after two days. */
  previousSiteSecrets?: readonly string[];
  /**
   * Your site's public hosts, for example `["shop.example", "www.shop.example"]`. Required before a
   * Web Bot Auth signature can count as verified: it stops signatures made for another website from
   * being replayed here. Falls back to `site` when that is a hostname.
   */
  publicHosts?: readonly string[];
  /**
   * For a server behind a CDN: how the CDN proves that a request came through it. Then its client
   * address and bot findings are used. Not needed inside a Cloudflare Worker or on Vercel.
   */
  edge?: EdgeTrust;
  /** Where events go. Default: Weelkit when `endpoint` and `ingestKey` are set, otherwise the console in development. */
  sink?: TelemetrySink | readonly TelemetrySink[];
  endpoint?: string;
  ingestKey?: string;
  /** Also print every event. */
  debug?: boolean;
  /** Serve the browser script at `<beaconPrefix>/b.js`. Default true. */
  beacon?: boolean;
  /** Path of the browser script and its endpoint, also below a base path of your site. Default "/_a". */
  beaconPrefix?: string;
  /** Paths that serve MCP, for clients that do not send `MCP-Protocol-Version`. Default ["/mcp"]. */
  mcpPaths?: readonly string[];
  /** Record JSON responses and file downloads too. Default false; requests that name an agent are always recorded. */
  trackApi?: boolean;
  /** Share of error responses to keep, 0 to 1, when nobody names an agent. Default 1. */
  errorSampleRate?: number;
  /** Runs after the built-in redaction of emails, tokens and ids. */
  redactPath?: (path: string) => string;
  /** Check Web Bot Auth signatures. Default true. */
  verifySignatures?: boolean;
  /** Extra Web Bot Auth signers you have vetted yourself. */
  signers?: readonly SignerEntry[];
  /** Address ranges per feed id. They replace the bundled list of the same name. */
  customIpRanges?: Record<string, string[]>;
  /**
   * When a bot's address is not on its operator's list and our copy is more than a day old, fetch that public list
   * again, at most once a day. Default true. The request goes to the operator and says nothing about the visitor.
   */
  refreshAddressLists?: boolean;
  /** Fetches a signer's key directory, for example through a cache of your own. */
  fetchKeyDirectory?: (url: string) => Promise<Response>;
  /** Clock, for tests. */
  nowMs?: () => number;
}

/** How a label was reached, rule by rule. Returned by `explainRequest()`. */
export interface ExplainTrace {
  tracked: boolean;
  dropReason?: string;
  surface?: Surface;
  steps: Array<{
    rule: "R0" | "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7";
    summary: string;
    evidenceAdded: EvidenceCode[];
  }>;
  event?: RequestEvent;
}
