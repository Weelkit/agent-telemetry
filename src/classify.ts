/**
 * The rules R0 to R7: from one request to one labelled event.
 *
 * - The result depends only on the request, the platform's own facts, the bundled data and signer keys.
 * - Nothing is ever called human. A browser is `browser_pending` until its page event arrives, and
 *   whatever does not fit a rule is `unknown`.
 * - Platform headers are not read here. Adapters read them, after proving where they run.
 */

import { isPublicIp, normalizeClientIp, type IpSnapshotMatcher } from "./cidr";
import { evaluateHygiene, mediaType } from "./hygiene";
import { resolveIdentity, type IdentityResolution } from "./identity";
import { canVerifyIdentity } from "./edge";
import type { SignerKeyStore } from "./keys";
import { placeOf } from "./options";
import { redactPath, redactText } from "./redact";
import { createSnapshotMatcher, detectAiReferral, matchDeclaredBot, REGISTRY_VERSION, unknownProductOf, type SignerEntry } from "./registry";
import { checkWebBotAuth, parsePublicHosts } from "./rfc9421";
import { computeVisitorKey, generateUuidV7 } from "./token";
import type {
  ClientInfo,
  ClientKind,
  EdgeVerdict,
  Env,
  EvidenceCode,
  ExplainTrace,
  Hint,
  McpInfo,
  NetInfo,
  RequestEvent,
  SdkInfo,
  TrustedPlatformContext,
  WebBotAuthCheckResult,
} from "./types";
import { SDK_NAME, SDK_VERSION } from "./version";
import { userAgentOf } from "./request";

/** Programs that name themselves. Anything not on this list is `unknown`, however odd it looks. */
const KNOWN_LIBRARY_RE =
  /^(?:curl\/|java-http-client\/|http-tiny\/|lwp(?:-|::)|wget\/|httpie\/|python-(?:requests|urllib|httpx)|python\/|aiohttp\/|go-http-client|node(?:-fetch)?(?:\/|$)|undici|axios\/|got\/|got \(|java\/|okhttp\/|apache-httpclient|ruby(?:\/|\s|$)|faraday|guzzlehttp|libwww-perl|powershell|postmanruntime|insomnia|k6\/|hey\/|wrk\/|scrapy\/|deno\/|bun\/|reqwest\/|dart\/|restsharp\/|fasthttp|colly\b|symfony httpclient|trafilatura\/|httpx(?:\/| - )|libcurl-agent\/)/i;

const AUTOMATED_BROWSER_UA_RE = /\b(?:HeadlessChrome|PhantomJS|Playwright|Puppeteer)\b/i;

/** Everything that calls itself a browser. Text browsers matter: people who are blind use them. */
const CALLS_ITSELF_BROWSER_RE = /^(?:Mozilla|Opera|Lynx|w3m|E?Links|edbrowse|URL\/Emacs|Emacs-w3m|Browsh|iCab|Dillo|NetSurf)\b/i;

/** Every browser on iOS runs Apple's engine, so its Chrome or Firefox version says nothing about headers. */
const IOS_RE = /\b(?:iPhone|iPad|iPod)\b|CriOS|FxiOS|EdgiOS/;

export interface ObserveRequestInput {
  request: {
    method: string;
    url: string;
    headers: Headers;
    /** Request target exactly as sent, when the runtime exposes it. */
    rawTarget?: string;
  };
  /** Null when the response does not exist yet. */
  status: number | null;
  responseContentType?: string | null;
  mcp?: McpInfo;
  platform: TrustedPlatformContext;
  site?: string;
  env?: Env;
  siteSecret?: string;
  tokenId?: string | null;
  beaconPrefix?: string;
  mcpPaths?: readonly string[];
  trackApi?: boolean;
  redactPath?: (path: string) => string;
  verifySignatures?: boolean;
  publicHosts?: readonly string[];
  signers?: readonly SignerEntry[];
  waitForKeys?: boolean;
  keyStore?: SignerKeyStore;
  snapshotMatcher?: IpSnapshotMatcher;
  fetchKeyDirectory?: (url: string) => Promise<Response>;
  nowMs?: number;
}

export function sdkInfo(matcher: IpSnapshotMatcher): SdkInfo {
  return { name: SDK_NAME, v: SDK_VERSION, registry: REGISTRY_VERSION, ipSnapshot: matcher.generatedAt.slice(0, 10) };
}

const BROWSERS: ReadonlyArray<readonly [string, RegExp]> = [
  ["edge", /\bEdg(?:e|A|iOS)?\/(\d+)/],
  ["opera", /\bOPR\/(\d+)/],
  ["samsung", /\bSamsungBrowser\/(\d+)/],
  ["firefox", /\b(?:Firefox|FxiOS)\/(\d+)/],
  ["chrome", /\b(?:Chrome|Chromium|CriOS)\/(\d+)/],
  ["safari", /\bVersion\/(\d+)(?:\.[\d.]*)? (?:Mobile\/\w+ )?Safari\//],
];

/** Family and major version: enough for compatibility reports, too little to single anyone out. */
export function browserOf(ua: string): ClientInfo["browser"] {
  for (const [family, re] of BROWSERS) {
    const major = re.exec(ua)?.[1];
    if (major) return { family, major: Number(major.slice(0, 6)) };
  }
  return undefined;
}

/**
 * R4: what kind of program sent this, from headers alone.
 *
 * Automation is reported only when a program says so itself: a headless brand, a library's own name,
 * the exact header shape of `fetch()` in Node, or a wish for Markdown first. A missing header is never evidence against anyone.
 * Old iPhones, text browsers used by blind people, smart TVs and privacy proxies all omit headers
 * that a modern Chrome sends, so whatever does not match a rule is `unknown`.
 *
 * The cost is deliberate: a script that copies only Chrome's User-Agent is `unknown` too, because a
 * person behind a header-stripping proxy looks exactly the same.
 */
export function classifyClientKindFromHeaders(headers: Headers, url: URL): { kind: ClientKind; evidence: EvidenceCode[] } {
  const get = (name: string) => (headers.get(name) ?? "").trim();
  const ua = userAgentOf(headers);
  const mode = get("sec-fetch-mode").toLowerCase();
  const dest = get("sec-fetch-dest").toLowerCase();
  const site = get("sec-fetch-site").toLowerCase();
  const html = get("accept").toLowerCase().includes("text/html");
  const lang = get("accept-language") !== "" && get("accept-language") !== "*";
  const anyFetchMetadata = Boolean(mode || dest || site);
  const chromium = IOS_RE.test(ua) ? 0 : Number(/\bChrom(?:e|ium)\/(\d+)/.exec(ua)?.[1] ?? 0);
  // Chromium 76 to 79, still shipped in TVs, sent the mode but not the destination.
  const sendsNoDest = chromium >= 76 && chromium < 80;
  const is = (kind: ClientKind, ...evidence: EvidenceCode[]) => ({ kind, evidence });

  if (AUTOMATED_BROWSER_UA_RE.test(ua) || /HeadlessChrome/i.test(get("sec-ch-ua"))) return is("automated_browser", "ua_headless_brand:hard");
  if (!anyFetchMetadata && KNOWN_LIBRARY_RE.test(ua)) return is("http_client", "known_http_client_ua:hard");
  if (mode === "cors" && !dest && !site && !sendsNoDest) return is("http_client", "undici_fetch_headers:strong");
  // Coding agents ask like this. A page can too, with `fetch()`, but then it is the referrer or a browser sends it.
  if (!anyFetchMetadata && ua && /^text\/(?:x-)?markdown(?![\w-])/i.test(get("accept")) && !get("referer") && !CALLS_ITSELF_BROWSER_RE.test(ua)) {
    return is("http_client", "asks_for_markdown:strong");
  }

  if (mode === "navigate" && html) {
    if (dest === "document" || dest === "iframe") {
      const evidence: EvidenceCode[] = ["fm_navigate:strong"];
      if (lang) evidence.push("al_present:weak");
      if (chromium >= 89 && url.protocol === "https:") {
        evidence.push(get("sec-ch-ua") ? "chua_coherent:strong" : "chua_missing_on_chromium:weak");
      }
      return is("browser", ...evidence);
    }
    if (!dest && sendsNoDest && lang) return is("browser", "fm_navigate_legacy:weak");
  }
  // A page loaded through the site's own service worker.
  if (dest === "empty" && (mode === "navigate" || mode === "same-origin") && site === "same-origin" && html && lang) {
    return is("browser", "fm_service_worker:strong");
  }

  if (!ua) return is("unknown", "missing_ua:weak");
  return is("unknown", !anyFetchMetadata && url.protocol !== "https:" ? "plain_http_no_fm:weak" : "insufficient_browser_evidence:weak");
}

/** Does the sender say that it is a program? Looks only at names, so a proxy that removes headers changes nothing. */
export function namesProgram(headers: Headers): boolean {
  const ua = userAgentOf(headers);
  const anyFetchMetadata = Boolean(headers.get("sec-fetch-mode")?.trim() || headers.get("sec-fetch-dest")?.trim() || headers.get("sec-fetch-site")?.trim());
  return headers.has("signature-agent") || AUTOMATED_BROWSER_UA_RE.test(ua) || /HeadlessChrome/i.test(headers.get("sec-ch-ua") ?? "") || (!anyFetchMetadata && KNOWN_LIBRARY_RE.test(ua)) || matchDeclaredBot(ua) !== null;
}

/** Who does this request say it is, and was that proven? The same for a page and for what its script posts. */
export async function identify(
  input: Pick<ObserveRequestInput, "request" | "platform" | "verifySignatures" | "publicHosts" | "signers" | "waitForKeys" | "fetchKeyDirectory" | "keyStore"> & { snapshotMatcher: IpSnapshotMatcher; nowMs: number },
): Promise<IdentityResolution> {
  const { request, nowMs } = input;
  const platform: TrustedPlatformContext = { ...input.platform, clientIp: normalizeClientIp(input.platform.clientIp) };
  const signature: WebBotAuthCheckResult =
    input.verifySignatures === false
      ? { present: false }
      : await checkWebBotAuth(request.url, request.headers, {
          method: request.method,
          rawTarget: request.rawTarget,
          nowMs,
          publicHosts: input.publicHosts,
          signers: input.signers,
          waitUntil: platform.waitUntil,
          waitForKeys: input.waitForKeys,
          fetchKeyDirectory: input.fetchKeyDirectory,
          keyStore: input.keyStore,
        });
  return resolveIdentity({ signature, platform, declaredBot: matchDeclaredBot(userAgentOf(request.headers)), matcher: input.snapshotMatcher, nowMs });
}

/** The address is reported, if at all, in `net.ip` under its own rule. A fingerprint is reported only for programs. */
function reportable({ clientIp: _address, ja4, ...rest }: EdgeVerdict, isProgram: boolean): EdgeVerdict {
  return ja4 !== undefined && isProgram ? { ...rest, ja4 } : rest;
}

/** Runs every rule and reports how each one decided. */
export async function observeAndExplain(input: ObserveRequestInput): Promise<ExplainTrace> {
  const steps: ExplainTrace["steps"] = [];
  const evidence: EvidenceCode[] = [];
  const note = (rule: ExplainTrace["steps"][number]["rule"], summary: string, added: EvidenceCode[] = []) => {
    evidence.push(...added);
    steps.push({ rule, summary, evidenceAdded: added });
  };
  const { headers } = input.request;
  const platform: TrustedPlatformContext = { ...input.platform, clientIp: normalizeClientIp(input.platform.clientIp) };
  const nowMs = input.nowMs ?? Date.now();
  const ua = userAgentOf(headers);
  const declaredBot = matchDeclaredBot(ua);
  const contentType = mediaType(input.responseContentType);
  const url = new URL(input.request.url);

  // ── R0: is this request worth an event? ──────────────────────────────────────────────────────
  const verdict = canVerifyIdentity(platform.edge) ? platform.edge?.bot?.status : undefined;
  const what = evaluateHygiene(input.request, {
    beaconPrefix: input.beaconPrefix,
    mcpPaths: input.mcpPaths,
    trackApi: input.trackApi,
    identityClaimed: Boolean(declaredBot) || headers.has("signature-agent") || Boolean(headers.get("signature-input")?.includes("web-bot-auth")) || verdict === "verified" || verdict === "impersonation",
    status: input.status,
    contentType,
  });
  if (!what.track) {
    note("R0", `Dropped (${what.dropReason})`);
    return { tracked: false, dropReason: what.dropReason, steps };
  }
  const method = input.request.method.toUpperCase() as RequestEvent["request"]["method"];
  const path = redactPath(what.path, input.redactPath);
  note("R0", `Tracked ${method} ${path} (surface=${what.surface}, outcome=${what.outcome})`);

  // ── R1 to R3: who does it say it is? ─────────────────────────────────────────────────────────
  const matcher = input.snapshotMatcher ?? createSnapshotMatcher();
  const who = await identify({ ...input, snapshotMatcher: matcher, nowMs });
  const { identity } = who;
  note("R1", who.platform.summary, who.platform.evidence);
  note("R2", who.signed.summary, who.signed.evidence);
  note("R3", who.declared.summary, who.declared.evidence);

  // ── R4: what kind of program is it? ──────────────────────────────────────────────────────────
  const { kind, evidence: headerEvidence } = classifyClientKindFromHeaders(headers, url);
  note("R4", `Header client kind=${kind}`, headerEvidence);

  // ── R5: platform scores, as evidence only ────────────────────────────────────────────────────
  const automation = platform.edge?.automation;
  const scoreEvidence: EvidenceCode[] = [];
  if (automation?.score !== undefined && automation.score < 30 && !automation.corporateProxy) scoreEvidence.push("platform_low_bot_score:weak");
  if (automation?.class && /^[a-z_]{1,40}$/.test(automation.class)) scoreEvidence.push(`platform_class_${automation.class}:weak`);
  note("R5", scoreEvidence.length > 0 ? "Platform automation signals recorded, label unchanged" : "No platform automation signal", scoreEvidence);

  const { site, env } = placeOf(url.host, platform.clientIp, input);

  // ── R6: did an AI product send this visitor? ─────────────────────────────────────────────────
  // A program is not a visitor, whoever wrote the link that it opens. An uncertain client kind must not hide a referral.
  const namesItself = identity !== null || kind === "http_client" || kind === "automated_browser";
  const referer = headers.get("referer");
  const knownHosts = parsePublicHosts(input.publicHosts).map((h) => h.host);
  const referralSiteHost = (() => {
    const bare = (h: string) => h.toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "");
    try {
      const refBare = referer ? bare(new URL(referer).host) : "";
      if (refBare) {
        const match = knownHosts.find((h) => bare(h) === refBare);
        if (match) return match;
        if (input.site && bare(input.site) === refBare) return input.site;
        if (bare(url.host) === refBare) return url.host;
      }
    } catch {
      // Ignore malformed Referer header.
    }
    return knownHosts[0] ?? (input.site?.includes(".") ? input.site : url.host);
  })();
  const referral = namesItself ? null : detectAiReferral(referer, url, referralSiteHost);
  note("R6", referral ? `AI referral: ${referral.source} (via ${referral.via})` : "No AI referral");

  // ── R7: the edge's own guess ─────────────────────────────────────────────────────────────────
  const hint: Hint = identity
    ? identity.status === "mismatch"
      ? "automation"
      : identity.class
    : what.surface === "mcp" && kind !== "browser"
      ? "mcp_client"
      : kind === "automated_browser" || kind === "http_client"
        ? "automation"
        : kind === "browser"
          ? what.outcome === "page"
            ? "browser_pending"
            : "not_a_view"
          : "unknown";
  note("R7", `Hint: ${hint}`);

  const net: NetInfo = {};
  if (platform.country) net.country = platform.country.toUpperCase().slice(0, 8);
  if (typeof platform.asn === "number") net.asn = platform.asn;
  if (platform.clientIp) {
    if (identity) {
      // Only for a check that a backend can really make. Link previews may run on a person's own phone.
      if (identity.verifiable && !platform.clientIpUnproven && isPublicIp(platform.clientIp)) net.ip = platform.clientIp;
    } else if (input.siteSecret) {
      net.visitorKey = await computeVisitorKey(input.siteSecret, nowMs, platform.clientIp, ua, site);
    }
  }

  // A person may be behind anything that does not call itself a program, however odd it looks.
  const isProgram = namesItself && (kind !== "browser" || identity?.status === "verified");
  const browser = namesItself ? undefined : browserOf(ua);
  const product = namesItself ? undefined : unknownProductOf(ua);
  if (product) evidence.push("ua_unknown_product:weak");
  const event: RequestEvent = {
    v: 3,
    kind: "request",
    eventId: generateUuidV7(nowMs),
    ts: new Date(nowMs).toISOString(),
    site,
    env,
    sdk: sdkInfo(matcher),
    request: {
      method,
      path,
      surface: what.surface,
      outcome: what.outcome,
      status: input.status,
      ...(contentType ? { contentType } : {}),
      ...(what.dest ? { dest: what.dest } : {}),
      purpose: what.purpose,
      ...(headers.has("if-none-match") || headers.has("if-modified-since") ? { revalidation: true as const } : {}),
    },
    tokenId: input.tokenId ?? null,
    client: { kind, evidence, ...(browser ? { browser } : {}), ...(product ? { product } : {}), ...(ua && isProgram ? { ua: redactText(ua).slice(0, 256) } : {}) },
    identity,
    ...(who.uaClaim ? { uaClaim: who.uaClaim } : {}),
    ...(who.conflicts.length > 0 ? { conflicts: who.conflicts } : {}),
    signature: who.signature,
    referral,
    platform: platform.edge ? reportable(platform.edge, isProgram) : null,
    ...(input.mcp ? { mcp: input.mcp } : {}),
    net,
    hint,
  };
  return { tracked: true, surface: what.surface, steps, event };
}
