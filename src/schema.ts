// Generated from schema/telemetry-v3.schema.json by `npm run schema`. Do not edit.

/** One delivery of telemetry events, version 3. */
export interface Envelope {
  v: 3;
  sentAt: string;
  events: TelemetryEvent[];
}

export type TelemetryEvent = RequestEvent | PageEvent;

/** One HTTP request, as the server saw it. */
export interface RequestEvent {
  v: 3;
  kind: "request";
  /** UUIDv7. A retry sends the same id, so receivers can store each event once. */
  eventId: string;
  /** When the request was observed, UTC. */
  ts: string;
  site: string;
  env: Env;
  sdk: SdkInfo;
  request: RequestInfo;
  /** Id of the visit token sent with this response. Never the token itself. */
  tokenId: string | null;
  client: ClientInfo;
  /** Who the sender says it is, and whether that was checked. Null when nobody was named. */
  identity: Identity | null;
  /** Bot named in the User-Agent when `identity` came from somewhere else. */
  uaClaim?: string;
  conflicts?: IdentityConflict[];
  signature: SignatureEvidence | null;
  /** Set when an AI product sent this visitor. */
  referral: Referral | null;
  platform: EdgeVerdict | null;
  mcp?: McpInfo;
  net: NetInfo;
  /** The edge's own guess, made without the page event. Advisory: final labels come from `labelRequest` or your backend. */
  hint: Hint;
  /** Present only when events like this one are sampled. Divide counts by it. */
  sampleRate?: number;
}

/** A cumulative snapshot of one page instance, reported by the browser script. Keep the maximum of each measure per `page.instance`. */
export interface PageEvent {
  v: 3;
  kind: "page";
  eventId: string;
  ts: string;
  site: string;
  env: Env;
  sdk: SdkInfo;
  page: PageInfo;
  /** Set when an AI product sent this visitor here. Only for the first page of a visit, not when it is loaded again, and never for programs. */
  referral?: Referral;
  /** Set when whoever sent this event names itself as a bot or agent, or is known to be one. Judged from this event's own request, because the page may have come from a cache that somebody else had filled. */
  identity?: Identity;
  binding: Binding;
  net: NetInfo;
}

export type Env = "production" | "preview" | "development";

export interface SdkInfo {
  name: string;
  v: string;
  /** Version of the bundled bot registry. */
  registry: string;
  /** Date of the bundled address lists. */
  ipSnapshot: string;
}

/** What was asked for. Says nothing about who asked. */
export type Surface = "html" | "markdown" | "llms_txt" | "robots_txt" | "sitemap" | "feed" | "pdf" | "file" | "mcp" | "api" | "well_known" | "other";

/** Whether this request can be a page view. Only `page` can. */
export type Outcome = "page" | "resource" | "redirect" | "error" | "probe" | "embedded" | "speculative";

export interface RequestInfo {
  method: "GET" | "HEAD" | "POST";
  /** No query string. Emails, tokens and other secrets are replaced. */
  path: string;
  surface: Surface;
  outcome: Outcome;
  /** Null when the adapter runs before the response exists (Next.js proxy). Never replace null with 200. */
  status: number | null;
  /** Type and subtype only. */
  contentType?: string;
  dest?: "document" | "iframe" | "empty" | "other";
  purpose: "none" | "prefetch" | "prerender";
  /** The client asked whether its cached copy is still current. */
  revalidation?: true;
}

/** What kind of program sent the request, judged from its headers. */
export type ClientKind = "browser" | "automated_browser" | "http_client" | "unknown";

export type EvidenceTier = "hard" | "strong" | "weak";

export type EvidenceCode = `${string}:${EvidenceTier}`;

export interface ClientInfo {
  kind: ClientKind;
  evidence: EvidenceCode[];
  browser?: {
    family: string;
    major: number;
  };
  /** First product in the User-Agent that no known browser sends, with its major version. A hint for you, not a verdict: browsers inside apps and company browsers have one too. */
  product?: string;
  /** User-Agent of a program that names itself. Never sent when a person may be behind the request. */
  ua?: string;
}

export type AgentClass = "ai_user_fetch" | "ai_agent" | "ai_search_crawler" | "ai_training_crawler" | "search_crawler" | "unfurler" | "monitor" | "feed_reader" | "other_bot";

export type Hint = AgentClass | "mcp_client" | "browser_pending" | "not_a_view" | "automation" | "unknown";

export interface Identity {
  name: string;
  operator?: string;
  class: AgentClass;
  /** `verified`: proven. `claimed`: said, not proven. `mismatch`: a fresh list that its operator calls complete, or the platform, says it is someone else. */
  status: "verified" | "claimed" | "mismatch";
  /** A published address list exists for this name, so a backend can check `net.ip`. */
  verifiable: boolean;
  edgeCheck: {
    method: "none" | "ip_snapshot" | "signature" | "platform";
    /** `no_coverage`: the address is not on the list, but the operator does not call that list complete, or the copy is too old to accuse anyone. `deferred`: a signature could not be checked yet. */
    result: "match" | "miss" | "no_coverage" | "deferred" | "invalid" | "not_run";
    snapshotAgeSec?: number;
  };
}

/** Two sources disagreed about the sender. */
export type IdentityConflict = "ua_vs_signature" | "ua_vs_platform" | "platform_vs_signature" | "platform_impersonation_vs_signature" | "platform_impersonation_vs_ip" | "invalid_signature_vs_platform";

export type SignatureReason = "incomplete-headers" | "headers-too-large" | "malformed" | "malformed-signature" | "malformed-signature-agent" | "missing-tag" | "missing-created-or-expires" | "missing-keyid" | "invalid-validity-window" | "not-yet-valid" | "expired" | "algorithm-mismatch" | "authority-not-covered" | "signature-agent-not-covered" | "signature-agent-mismatch" | "too-many-components" | "duplicate-component" | "unsupported-component" | "missing-component" | "public-hosts-not-configured" | "authority-not-ours" | "signer-not-allowlisted" | "directory-unavailable" | "key-not-found" | "signature-mismatch" | "verifier-error";

/** What the edge learned from a Web Bot Auth signature. One edge process cannot see a replay at another, so receivers should store `sigHash` until `expires` and treat a repeated `nonce` as a replay. */
export interface SignatureEvidence {
  outcome: "verified" | "invalid" | "unverified";
  reason?: SignatureReason;
  label?: string;
  /** `Signature-Agent` URL without its query. A claim unless `outcome` is `verified`. */
  signer?: string;
  operator?: string;
  /** The signer hosts browsers for many customers, and the customer is unknown. */
  platformSigner?: boolean;
  keyId?: string;
  /** RFC 7638 thumbprint of the key that verified the signature. */
  keyThumbprint?: string;
  alg?: "ed25519";
  created?: number;
  expires?: number;
  nonce?: string;
  coveredComponents?: string[];
  /** The configured public host the signature was checked against. */
  authority?: string;
  /** base64url SHA-256 of the signature bytes. */
  sigHash?: string;
  keyset?: "fresh" | "stale";
  keysetFetchedAt?: number;
  /** Lets a backend finish a check the edge could not. Present only when no covered component can carry visitor data. */
  proof?: {
    base: string;
    signature: string;
  };
}

export interface Referral {
  source: string;
  /** `marker` is a parameter the vendor adds itself, such as Google's `googsrc=ai-uk`. */
  via: "referrer" | "utm" | "marker";
  /** The visitor opened an advertisement. */
  paid?: true;
}

export type EdgePlatform = "cloudflare" | "vercel" | "fastly" | "cloudfront" | "akamai" | "netlify";

/** How a platform's facts reached this process. The channel decides what they may prove. */
export type TrustChannel = "in_process" | "mtls" | "attested_header" | "private_network" | "shared_secret" | "platform_header" | "source_ip" | "none";

/** What an edge platform reported about the request. */
export interface EdgeVerdict {
  platform: EdgePlatform;
  channel: TrustChannel;
  /** The operator confirmed that a client's own copy of these headers cannot reach the app. */
  vouched?: true;
  /** Used inside the process. Never part of an event. */
  clientIp?: string;
  asn?: number;
  country?: string;
  /** TLS fingerprint. Sent only for bots, headless browsers and HTTP libraries, never for a possible person. */
  ja4?: string;
  bot?: {
    status: "verified" | "claimed" | "impersonation" | "unverified";
    via?: "signature" | "ip_or_dns" | "unspecified";
    /** From the platform. Never copied from the User-Agent. */
    name?: string;
    category?: string;
  };
  automation?: {
    /** Evidence only. Cloudflare documents 0 as "not computed", so it is never recorded. */
    score?: number;
    class?: string;
    corporateProxy?: boolean;
    jsDetectionPassed?: boolean;
  };
}

/** JSON-RPC method and tool name. Never arguments. */
export interface McpInfo {
  method?: string;
  tool?: string;
  /** Number of calls, when several were sent together. */
  batch?: number;
}

export interface NetInfo {
  country?: string;
  asn?: number;
  /** Pseudonym that changes every UTC day: a keyed hash of address, User-Agent and site. Absent without a site secret, and when an identity is claimed. */
  visitorKey?: string;
  /** Sent only when `identity.verifiable` is true, to check the claim. Do not store it. */
  ip?: string;
}

export type Nav = "load" | "reload" | "back_forward" | "bfcache" | "prerender" | "spa";

export interface PageInfo {
  /** Random id of this page view. */
  instance: string;
  /** 0, 1, 2 and so on. Later snapshots include everything in earlier ones. */
  seq: number;
  path: string;
  nav: Nav;
  /** The page ran inside a frame. */
  embedded: boolean;
  referrerOrigin?: string;
  utmSource?: string;
  /** Time on screen, rounded down to one of these steps. */
  visibleMs: 0 | 1000 | 3000 | 10000 | 30000 | 60000 | 180000 | 600000;
  scrollPct: 0 | 25 | 50 | 75 | 100;
  /** At least one trusted click, tap, key press or wheel event. Which one is never recorded. `false` proves nothing about a visitor. */
  interacted: boolean;
  /** Bit 0: `navigator.webdriver`. Bit 1: headless brand in the browser. Bit 2: whoever delivered this event names a bot, a headless browser or an HTTP library, or is known to be a bot. */
  automation: number;
  aiBrowser?: string;
  /** The browser showed a copy that it had kept itself. The visit token in such a copy is never sent, because it would recognise the visitor like a cookie. */
  cached?: true;
}

/** What the visit token proved when the snapshot arrived. It carries the edge's own evidence, so a page event can be labelled without its request event. */
export interface Binding {
  /** `expired`: genuine, over 48 hours old, as on a page that a CDN has kept for days. `bad`: not issued by this site. `absent`: none was sent. `unchecked`: no site secret is configured. */
  status: "ok" | "expired" | "bad" | "absent" | "unchecked";
  /** Same as in the request event. Left out when the token has expired. */
  tokenId?: string;
  /** Rounded down to whole days when the token has expired. */
  ageSec?: number;
  /** What the server thought of the client that received the token. */
  edgeKind?: "browser" | "automated" | "unknown";
  /** The page was prefetched or prerendered before it was opened. */
  speculative?: boolean;
  statusUnknown?: boolean;
  /** The page was an error page. */
  errorPage?: boolean;
  samePath?: boolean;
  /** Absent when the visitor's address is unknown. False is not suspicious on its own: phones change networks. */
  sameClient?: boolean;
}

/** What a receiver should answer with status 200. */
export interface IngestResponse {
  accepted: number;
  duplicates: number;
  rejected: Array<{
    index: number;
    eventId?: string;
    code: string;
  }>;
}
