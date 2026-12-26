/**
 * `createObserver` ties the parts together: hygiene and labels, visit tokens, page events and delivery.
 * Adapters are thin layers over it. Creating one does no work, so it is safe at module scope.
 */

import { addressLists } from "./address-lists";
import { EventBatcher, type BatcherOptions } from "./batcher";
import { normalizeClientIp, isPublicIp } from "./cidr";
import { classifyClientKindFromHeaders, identify, namesProgram, observeAndExplain, sdkInfo } from "./classify";
import { Courier } from "./delivery";
import { reportInternalError, runDetached, warnOnce } from "./detached";
import { resolveEdge } from "./edge-trust";
import { evaluateHygiene, isDocumentRequest, mediaType, canonicalizePath } from "./hygiene";
import { placeOf, resolveOptions, type ResolvedOptions } from "./options";
import { pausingHost } from "./platform";
import { isOwnOrigin, isSameSitePost, parseBeacon } from "./page";
import { redactPath, redactText } from "./redact";
import { createSnapshotMatcher, findBotByName, findReferral } from "./registry";
import { weelkitSink } from "./sinks/http";
import { consoleSink } from "./sinks/console";
import { computeVisitorKey, generateUuidV7, mintVisitToken, readVisitToken, type TokenFacts, type TokenSubject, type VisitToken } from "./token";
import type {
  Binding,
  ExplainTrace,
  Identity,
  McpInfo,
  NetInfo,
  ObserverOptions,
  PageEvent,
  RequestEvent,
  TelemetryEvent,
  TelemetrySink,
  TrustedPlatformContext,
} from "./types";
import { userAgentOf } from "./request";

export interface RequestLike {
  method: string;
  url: string;
  headers: Headers;
  /** Request target exactly as sent, when the runtime exposes it. */
  rawTarget?: string;
  /** The runtime's own request object. */
  native?: unknown;
}

export interface ResponseFacts {
  request: RequestLike;
  /** Null when the response does not exist yet. */
  status: number | null;
  contentType?: string | null;
  platform: TrustedPlatformContext;
}

export interface Observer {
  readonly options: ResolvedOptions;
  readonly beaconPrefix: string;
  readonly scriptPath: string;
  readonly ingestPath: string;
  readonly mcpPaths: readonly string[];
  /**
   * Which of the SDK's own two addresses is this? A base path in front and a slash at the end do not matter:
   * frameworks add both (`basePath` and `trailingSlash` in Next.js, `base` in Astro). Null without the browser script.
   */
  ownRoute(pathname: string): "script" | "events" | null;
  /** Adds what the CDN in front proved, according to the `edge` option. Without that option, `platform` as it is. */
  resolveEdge(request: RequestLike, platform: TrustedPlatformContext): Promise<TrustedPlatformContext>;
  /** What a visit token for this response would say, or null when the response is not a page. */
  tokenFacts(facts: ResponseFacts): { facts: TokenFacts; subject: TokenSubject } | null;
  /** Creates the visit token for a page response. Null without `siteSecret`, or when it is not a page. */
  mintToken(facts: ResponseFacts): Promise<VisitToken | null>;
  /** Turns a finished request into an event. Null when the request is not worth one. */
  observe(
    facts: ResponseFacts & {
      mcp?: McpInfo;
      tokenId?: string | null;
      /**
       * Wait up to 5 s for a signer's keys on the first signed request. Default true, because adapters
       * observe after the response is sent. Pass false if you await `observe` before responding.
       */
      waitForKeys?: boolean;
    },
  ): Promise<RequestEvent | null>;
  /** Turns a post from the browser script into an event. Null when it is malformed or from another site. */
  observePage(facts: { body: unknown; request: RequestLike; platform: TrustedPlatformContext }): Promise<PageEvent | null>;
  /** Hands an event to the sinks. Never throws. With `waitUntil`, or where the host may stop the process, it is sent now, otherwise in a batch. */
  record(event: TelemetryEvent | null, waitUntil?: (p: Promise<unknown>) => void): void;
  /**
   * Runs work after the response, for example `observe` and `record`. An error in it is reported and goes no
   * further. `flush` and `shutdown` wait for it, unless the platform does so itself through `waitUntil`.
   */
  background(task: () => Promise<unknown>, platform: TrustedPlatformContext): void;
  /** Sends everything that is waiting. With `waitUntil` nothing waits, because every event is sent at once. */
  flush(): Promise<void>;
  /** Sends what is left, for at most `deadlineMs` (default 5000). */
  shutdown(deadlineMs?: number): Promise<void>;
  readonly stats: { queued: number; delivered: number; dropped: number };
}

/**
 * Does this address belong to the visitor? Without `trustProxy` it can be the proxy's, which all visitors
 * share. Then it cannot show that two requests came from the same one.
 */
function isVisitorAddress(ip: string | undefined, headers: Headers, platform: TrustedPlatformContext): boolean {
  if (!ip || !isPublicIp(ip) || platform.clientIpUnproven) return false;
  if (platform.edge?.clientIp) return true;
  const forwarded = headers.get("x-forwarded-for");
  return !forwarded || forwarded.split(",").some((hop) => normalizeClientIp(hop.trim()) === ip);
}

/** A bundled list that is older than this may no longer be right about a genuine bot either: operators give addresses back. */
const OLD_LIST_SEC = 90 * 86_400;

/** Says once per list that it is too old for one of its two uses. */
function warnAboutOldList(event: RequestEvent, wasTried: boolean): void {
  const { identity, client } = event;
  const age = identity?.edgeCheck.snapshotAgeSec;
  if (!identity || age === undefined) return;
  const isTooOldToAccuse = client.evidence.includes("snapshot_stale:weak");
  if (!isTooOldToAccuse && age <= OLD_LIST_SEC) return;
  const feed = findBotByName(identity.name)?.feedId ?? identity.name;
  warnOnce(
    `old-list:${feed}`,
    `The address list "${feed}" is ${age < 172_800 ? `${Math.round(age / 3600)} hours` : `${Math.round(age / 86_400)} days`} old. ` +
      (wasTried ? "It could not be renewed from here. " : "") +
      (isTooOldToAccuse ? `It still confirms a genuine ${identity.name}, but it no longer exposes a fake one. ` : "By now some of its addresses may belong to somebody else. ") +
      `Update this package, or pass current ranges as customIpRanges: { "${feed}": [...] }.`,
  );
}

const printer = consoleSink((line) => console.log(line));

/** Where the script and its page events live, as a path without a slash at its end. */
export function cleanPrefix(prefix: string | undefined): string {
  return `/${(prefix ?? "/_a").replace(/^\/+|\/+$/g, "") || "_a"}`;
}

export function createObserver(rawOptions: ObserverOptions & BatcherOptions = {}, platformEnv?: unknown): Observer {
  const opts = resolveOptions(rawOptions, platformEnv);
  const beaconPrefix = cleanPrefix(opts.beaconPrefix);
  const mcpPaths = (opts.mcpPaths ?? ["/mcp"]).map((p) => canonicalizePath(p).toLowerCase());
  const matcher = createSnapshotMatcher(opts.customIpRanges);
  const now = () => opts.nowMs?.() ?? Date.now();

  /** Without it everything seems to work, and most labels stay `unknown` or weak. */
  function askForSecret(env: TelemetryEvent["env"]): void {
    if (env !== "production" || !opts.hasNoSecret || opts.beacon === false) return;
    warnOnce(
      "no-secret",
      "WEELKIT_SITE_SECRET is not set, so page views cannot be tied to requests: they count as unbound, with weak labels, and there is no visitorKey. " +
        "Create a secret with: openssl rand -hex 32",
    );
  }

  const mayRefresh = opts.refreshAddressLists !== false;

  /** The operator may have added the address since our copy was made. True while a newer copy is on its way. */
  function isRenewingList(identity: Identity | null, platform: TrustedPlatformContext): boolean {
    const check = identity?.edgeCheck;
    // Without an age the list is the site's own.
    if (!mayRefresh || check?.method !== "ip_snapshot" || check.result === "match" || check.snapshotAgeSec === undefined) return false;
    const feedId = findBotByName(identity!.name)?.feedId;
    return feedId !== undefined && addressLists.refresh(feedId, now(), platform.waitUntil);
  }

  const sinks: TelemetrySink[] = opts.sink
    ? [opts.sink].flat() as TelemetrySink[]
    : opts.endpoint && opts.ingestKey
      ? [weelkitSink({ endpoint: opts.endpoint, ingestKey: opts.ingestKey })]
      : [];
  if (!opts.sink && Boolean(opts.endpoint) !== Boolean(opts.ingestKey)) {
    warnOnce("half-configured", `${opts.endpoint ? "WEELKIT_INGEST_KEY" : "WEELKIT_ENDPOINT"} is missing, so nothing is sent to Weelkit.`);
  }
  // One of each per sink, so a slow or broken destination cannot hold up the others.
  let couriers: Courier[] | undefined;
  let batchers: EventBatcher[] | undefined;
  /** Work that has not handed its event to a batcher yet. */
  const working = new Set<Promise<void>>();

  function print(event: TelemetryEvent): boolean {
    if (opts.debug || (sinks.length === 0 && event.env === "development")) {
      void printer.send([event]);
      return true;
    }
    return false;
  }

  function tokenFacts({ request, status, contentType, platform }: ResponseFacts) {
    if (request.method.toUpperCase() !== "GET") return null;
    const type = mediaType(contentType);
    const isPage =
      status === null || status === 304
        ? // No content type to go by, so ask whether a browser wanted a page.
          isDocumentRequest(request.method, request.headers) && (type === undefined || /html/.test(type))
        : (status < 300 || status >= 400) && (type === "text/html" || type === "application/xhtml+xml");
    if (!isPage) return null;
    const url = new URL(request.url);
    const what = evaluateHygiene(request, { beaconPrefix, mcpPaths, status, contentType: type });
    if (!what.track || what.surface !== "html") return null;
    const userAgent = userAgentOf(request.headers);
    const { kind } = classifyClientKindFromHeaders(request.headers, url);
    const automated = kind === "http_client" || kind === "automated_browser" || namesProgram(request.headers);
    const facts: TokenFacts = {
      edgeKind: automated ? "automated" : kind === "browser" ? "browser" : "unknown",
      speculative: what.purpose !== "none",
      statusUnknown: status === null,
      errorPage: status !== null && status >= 400,
    };
    return { facts, subject: { host: url.host, path: what.path, clientIp: normalizeClientIp(platform.clientIp), userAgent } };
  }

  return {
    options: opts,
    beaconPrefix,
    scriptPath: `${beaconPrefix}/b.js`,
    ingestPath: `${beaconPrefix}/e`,
    mcpPaths,
    ownRoute(pathname) {
      if (opts.beacon === false) return null;
      const path = pathname.replace(/\/$/, "");
      return path.endsWith(`${beaconPrefix}/b.js`) ? "script" : path.endsWith(`${beaconPrefix}/e`) ? "events" : null;
    },
    resolveEdge: async (request, platform) => resolveEdge(request, platform, opts.edge, opts.publicHosts, now),
    tokenFacts,

    async mintToken(response) {
      if (!opts.siteSecret) return null;
      const token = tokenFacts(response);
      return token && mintVisitToken(opts.siteSecret, token.facts, token.subject, now());
    },

    async observe({ request, status, contentType, platform, mcp, tokenId, waitForKeys }) {
      const { event } = await observeAndExplain({
        request,
        status,
        responseContentType: contentType,
        mcp,
        platform,
        site: opts.site,
        env: opts.env,
        siteSecret: opts.siteSecret,
        tokenId,
        beaconPrefix,
        mcpPaths,
        trackApi: opts.trackApi,
        redactPath: opts.redactPath,
        verifySignatures: opts.verifySignatures,
        publicHosts: opts.publicHosts,
        signers: opts.signers,
        waitForKeys: waitForKeys ?? true,
        snapshotMatcher: matcher,
        fetchKeyDirectory: opts.fetchKeyDirectory,
        nowMs: now(),
      });
      if (!event) return null;
      askForSecret(event.env);
      if (event.signature?.reason === "public-hosts-not-configured") {
        warnOnce(
          "public-hosts",
          "A signed agent request arrived, but publicHosts is not set, so its signature cannot be trusted. " +
            'Set publicHosts: ["your-domain.example"] or WEELKIT_PUBLIC_HOSTS.',
        );
      }
      if (!isRenewingList(event.identity, platform)) warnAboutOldList(event, mayRefresh);
      const ip = normalizeClientIp(platform.clientIp);
      const viaProxy = request.headers.has("x-forwarded-for") || event.identity !== null;
      if ((platform.platform === "node" || platform.platform === "hono") && event.env === "production" && ip && !isPublicIp(ip) && viaProxy) {
        warnOnce(
          "trust-proxy",
          "Requests arrive through a proxy, so every visitor seems to have the same address and crawlers cannot be checked. " +
            "If this server is reachable only through that proxy, set trustProxy to the number of proxies in front of it.",
        );
      }
      const rate = opts.errorSampleRate ?? 1;
      const { outcome } = event.request;
      if (rate < 1 && (outcome === "error" || outcome === "probe") && !event.identity && !event.referral) {
        if (!(Math.random() < rate)) return null;
        event.sampleRate = rate;
      }
      return event;
    },

    async observePage({ body, request, platform }) {
      const url = new URL(request.url);
      if (!isSameSitePost(request.headers, url.host, opts.publicHosts)) {
        if (request.headers.get("sec-fetch-site") === null) {
          warnOnce("beacon-origin", `A page event came from an origin other than ${url.host}. If a proxy changes the Host header, set publicHosts.`);
        }
        return null;
      }
      const parsed = parseBeacon(body);
      if (!parsed) return null;
      const nowMs = now();
      const userAgent = userAgentOf(request.headers);
      const clientIp = normalizeClientIp(platform.clientIp);
      const { site, env } = placeOf(url.host, clientIp, opts);
      askForSecret(env);
      const { page } = parsed;
      // The page itself may have come from a cache, or with other headers than this post.
      const { identity } = await identify({
        request,
        platform,
        verifySignatures: opts.verifySignatures,
        publicHosts: opts.publicHosts,
        signers: opts.signers,
        fetchKeyDirectory: opts.fetchKeyDirectory,
        waitForKeys: true,
        snapshotMatcher: matcher,
        nowMs,
      });
      if (identity || namesProgram(request.headers)) page.automation |= 4;
      isRenewingList(identity, platform);

      const isFromHere = page.referrerOrigin !== undefined && isOwnOrigin(page.referrerOrigin, request.headers, url.host, opts.publicHosts);
      if (isFromHere) delete page.referrerOrigin;
      // Loading a page again repeats its referrer, and in a frame that is the page around it. A program is not a visitor.
      const isLanding = (page.nav === "load" || page.nav === "prerender") && !page.embedded && !page.automation && !isFromHere;
      const referral = isLanding ? findReferral({ referrer: page.referrerOrigin, utmSource: page.utmSource, marker: parsed.marker }, url.host) : null;

      const binding: Binding = !parsed.token
        ? { status: "absent" }
        : !opts.siteSecret
          ? { status: "unchecked" }
          : await readVisitToken([opts.siteSecret, ...(opts.previousSiteSecrets ?? [])], parsed.token, { host: url.host, path: page.path, clientIp, userAgent }, nowMs, isVisitorAddress(clientIp, request.headers, platform));
      const net: NetInfo = {};
      if (platform.country) net.country = platform.country.toUpperCase().slice(0, 8);
      if (typeof platform.asn === "number") net.asn = platform.asn;
      if (clientIp && opts.siteSecret && !identity) net.visitorKey = await computeVisitorKey(opts.siteSecret, nowMs, clientIp, userAgent, site);

      return {
        v: 3,
        kind: "page",
        eventId: generateUuidV7(nowMs),
        ts: new Date(nowMs).toISOString(),
        site,
        env,
        sdk: sdkInfo(matcher),
        page: { ...page, path: redactPath(page.path, opts.redactPath) },
        ...(referral ? { referral } : {}),
        ...(identity ? { identity } : {}),
        binding,
        net,
      };
    },

    record(event, waitUntil) {
      if (!event) return;
      try {
        if (!print(event) && sinks.length === 0) {
          warnOnce(
            "no-sink",
            "Events are observed but sent nowhere. Pass a sink (for example ndjsonSink()), or set WEELKIT_ENDPOINT and WEELKIT_INGEST_KEY.",
          );
        }
        if (waitUntil) {
          couriers ??= sinks.map((sink) => new Courier(sink, { maxRetries: 2, maxPauseMs: 5000, pauseAfter: 3 }));
          for (const courier of couriers) waitUntil(courier.send([event]));
        } else {
          batchers ??= sinks.map((sink) => new EventBatcher(sink, rawOptions));
          const host = batchers.length > 0 ? pausingHost() : undefined;
          for (const batcher of batchers) {
            batcher.add(event);
            if (host) void batcher.flush(); // The timer might never run.
          }
          if (host) {
            warnOnce(
              "pausing-host",
              `${host} may stop this process as soon as a response is out, and events on their way are lost then. Each one is sent at once. ` +
                (host === "Cloud Run" ? "To lose none, choose instance-based billing, which keeps the CPU on, or await flush() before the request ends." : "To lose none, await flush() before the function returns."),
            );
          }
        }
      } catch (err) {
        reportInternalError(err);
      }
    },

    background(task, platform) {
      const done = runDetached(task, platform.waitUntil);
      if (platform.waitUntil && !platform.longLived) return;
      working.add(done);
      void done.then(() => working.delete(done));
    },

    async flush() {
      await Promise.all(working);
      await Promise.all((batchers ?? []).map((b) => b.flush()));
    },

    async shutdown(deadlineMs = 5000) {
      const startedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(working), new Promise<void>((resolve) => void (timer = setTimeout(resolve, deadlineMs / 2)))]);
      clearTimeout(timer);
      const left = Math.max(0, deadlineMs - (Date.now() - startedAt));
      await Promise.all((batchers ?? []).map((b) => b.shutdown(left)));
    },

    get stats() {
      const total = { queued: 0, delivered: 0, dropped: 0 };
      for (const s of [...(batchers ?? []).map((b) => b.stats), ...(couriers ?? []).map((c) => ({ queued: 0, delivered: c.delivered, dropped: c.dropped }))]) {
        total.queued += s.queued;
        total.delivered += s.delivered;
        total.dropped += s.dropped;
      }
      return total;
    },
  };
}

/** Shows how a request would be labelled, rule by rule. Sends nothing. */
export async function explainRequest(
  request: RequestLike,
  opts: ObserverOptions & { status?: number | null; contentType?: string | null; platform?: TrustedPlatformContext } = {},
): Promise<ExplainTrace> {
  const resolved = resolveOptions(opts, {});
  return observeAndExplain({
    request,
    status: opts.status === undefined ? 200 : opts.status,
    responseContentType: opts.contentType,
    platform: opts.platform ?? { platform: "generic" },
    ...resolved,
    verifySignatures: opts.verifySignatures,
    waitForKeys: true,
    snapshotMatcher: createSnapshotMatcher(opts.customIpRanges),
    nowMs: opts.nowMs?.(),
  });
}

/** Reads the JSON-RPC method and tool name from an MCP request body. Never the arguments. */
export function readMcp(body: unknown): McpInfo | undefined {
  let data = body;
  if (typeof data === "string") {
    if (!data || data.length > 65_536) return undefined;
    try {
      data = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  const calls = Array.isArray(data) ? data : [data];
  const first = calls.find((c) => typeof c?.method === "string") as { method: string; params?: { name?: unknown } } | undefined;
  if (!first) return undefined;
  const tool = first.params?.name;
  return {
    method: redactText(first.method.slice(0, 1024)).slice(0, 64),
    ...(typeof tool === "string" ? { tool: redactText(tool.slice(0, 1024)).slice(0, 128) } : {}),
    ...(calls.length > 1 ? { batch: calls.length } : {}),
  };
}
