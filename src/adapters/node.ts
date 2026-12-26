/**
 * Node's own HTTP servers and everything built on them: `app.use(agentTelemetry())` in Express or
 * Connect, `fastify.addHook("onRequest", (req, reply, done) => telemetry(req.raw, reply.raw, done))`.
 *
 * The client address is the socket's, and no `X-Forwarded-*` header is read, unless `trustProxy` says how
 * many proxies of your own are in front. Set it only if the server cannot be reached around them: anyone
 * who can connect directly could otherwise claim any address.
 */

import { createCipheriv, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { reportInternalError } from "../detached";
import { resolveEdgeSync, type EdgeProof } from "../edge-trust";
import { createObserver, readMcp, type Observer, type RequestLike, type ResponseFacts } from "../observer";
import { MAX_BEACON_BYTES } from "../page";
import { forwardedClientIp } from "../platform";
import { KEY_LABELS, packToken, tokenAad, tokenIv, tokenPlaintext, type VisitToken } from "../token";
import type { TrustedPlatformContext } from "../types";
import { BEACON_SCRIPT, isFirstWatcher, SCRIPT_HEADERS, vercelWaitUntil, type AdapterOptions, type TelemetryControls } from "./shared";
import { canonicalizePath, isMcpRequest } from "../hygiene";
import { isHost } from "../request";

export interface NodeAdapterOptions extends AdapterOptions {
  /** Number of proxies you control in front of this server. Default: none. */
  trustProxy?: false | number;
  /**
   * Send what is left on SIGTERM and SIGINT. Then the process stops as it would have without this
   * option, unless your own code also listens for the signal. Default false: call `shutdown()` yourself.
   */
  handleSignals?: boolean;
}

type NodeRequest = IncomingMessage & { body?: unknown; originalUrl?: string };

export interface NodeTelemetryMiddleware extends TelemetryControls {
  (req: NodeRequest, res: ServerResponse, next?: (err?: unknown) => void): void;
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)?.split(",")[0]!.trim() || undefined;

const trustedHop = (v: string | string[] | undefined, trustProxy: number): string | undefined => {
  const raw = Array.isArray(v) ? v.join(",") : v;
  if (!raw) return undefined;
  const hops = raw.split(",").map((h) => h.trim()).filter(Boolean);
  return hops.length >= trustProxy ? hops[hops.length - trustProxy] : undefined;
};

function toWebHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || name.startsWith(":")) continue; // HTTP/2 puts `:path` and others here.
    for (const v of Array.isArray(value) ? value : [value]) {
      try {
        headers.append(name, v);
      } catch {
        // Node accepts a few bytes in values that `Headers` does not. Losing one header beats losing the event.
      }
    }
  }
  return headers;
}

/** The path the client asked for. A proxy-style target (`GET http://other/path`) must not choose the host. */
function targetPath(target: string | undefined): string {
  if (!target) return "/";
  if (target.startsWith("/")) return target;
  const path = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(.*)$/i.exec(target)?.[1];
  return path?.startsWith("/") ? path : `/${path ?? ""}`;
}

function requestUrl(req: NodeRequest, target: string | undefined, opts: NodeAdapterOptions): string {
  const trustProxy = typeof opts.trustProxy === "number" && opts.trustProxy >= 1 ? Math.floor(opts.trustProxy) : 0;
  const forwardedProto = trustProxy ? trustedHop(req.headers["x-forwarded-proto"], trustProxy)?.toLowerCase() : undefined;
  const encrypted = (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : encrypted ? "https" : "http";
  const candidates = [
    trustProxy ? trustedHop(req.headers["x-forwarded-host"], trustProxy) : undefined,
    first(req.headers.host) ?? first(req.headers[":authority"] as string | undefined),
    opts.site,
  ];
  const host = candidates.find((h) => h !== undefined && isHost(h)) ?? "unknown.invalid";
  // Escaped, so that no byte of the target can end the path early.
  const path = targetPath(target).replace(/#/g, "%23");
  return `${proto}://${host}${path}`;
}

/** Collects at most `max` bytes. Null when there is more. */
function readBody(req: NodeRequest, max: number): Promise<unknown> {
  const { body } = req;
  if (Buffer.isBuffer(body)) return Promise.resolve(body.length <= max ? body.toString("utf8") : null);
  if (typeof body === "string" && body) return Promise.resolve(body);
  // Express 4 sets `{}` for bodies that its parser did not read, so an empty object means nothing.
  if (typeof body === "object" && body !== null && Object.keys(body).length > 0) return Promise.resolve(body);
  if (req.readableEnded || req.destroyed) return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (value: string | null) => {
      clearTimeout(timer);
      req.off("data", onData).off("end", onEnd).off("error", onStop).off("close", onStop);
      if (value === null) req.resume(); // Let the rest pass without keeping it.
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > max) finish(null);
      else chunks.push(buf);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const onStop = () => finish(null);
    const timer = setTimeout(onStop, 2000);
    timer.unref();
    req.on("data", onData).on("end", onEnd).on("error", onStop).on("close", onStop);
  });
}

/** Creates tokens without a promise, because Node sends headers synchronously. Same format as `mintVisitToken`. */
export function createSyncMinter(secret: string): (token: NonNullable<ReturnType<Observer["tokenFacts"]>>, nowMs: number) => VisitToken {
  const derive = (label: string) => createHmac("sha256", secret).update(label).digest();
  const key = derive(KEY_LABELS.token);
  const seedBytes = derive(KEY_LABELS.seed);
  const seed = new DataView(seedBytes.buffer, seedBytes.byteOffset, seedBytes.length);
  return ({ facts, subject }, nowMs) => {
    const iv = tokenIv(nowMs);
    const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(tokenAad(subject.host));
    const sealed = Buffer.concat([cipher.update(tokenPlaintext(facts, subject, seed)), cipher.final(), cipher.getAuthTag()]);
    return packToken(iv, sealed);
  };
}

function hmacMatches(secret: string, message: string, signature: string): boolean {
  return timingSafeEqual(createHmac("sha256", secret).update(message).digest(), Buffer.from(signature, "hex"));
}

/**
 * Proof for the `edge` option: the CDN's client certificate has one of these SHA-256 fingerprints. Your
 * TLS server has to ask for it (`requestCert: true`). Use a certificate of your own zone: Cloudflare's
 * global one is shared by all its customers.
 */
export function pinnedCertificate(fingerprints: readonly string[]): EdgeProof {
  const plain = (f: string) => f.replace(/[^0-9a-f]/gi, "").toLowerCase();
  const allowed = new Set(fingerprints.map(plain).filter((f) => f.length === 64));
  return {
    type: "mtls",
    verify: (request) => {
      const socket = (request as IncomingMessage | undefined)?.socket as { getPeerCertificate?: () => { fingerprint256?: string } } | undefined;
      const fingerprint = socket?.getPeerCertificate?.()?.fingerprint256;
      return fingerprint !== undefined && allowed.has(plain(fingerprint));
    },
  };
}

type HeaderArg = OutgoingHttpHeaders | OutgoingHttpHeader[] | Array<[string, OutgoingHttpHeader]> | undefined;

/** Name and value pairs, from any of the three forms that `writeHead` takes. */
function pairsOf(arg: HeaderArg): Array<readonly [string, unknown]> {
  if (!arg) return [];
  if (!Array.isArray(arg)) return Object.entries(arg);
  if (Array.isArray(arg[0])) return arg as Array<[string, OutgoingHttpHeader]>;
  return Array.from({ length: arg.length >> 1 }, (_, i) => [String(arg[2 * i]), arg[2 * i + 1]] as const);
}

function headerFrom(arg: HeaderArg, name: string): string | undefined {
  const value = pairsOf(arg).find(([k]) => String(k).toLowerCase() === name)?.[1];
  return value === undefined ? undefined : String(value);
}

/** A copy with the token added. Applications use one headers object for many responses, so theirs must not change. */
function withTiming(arg: NonNullable<HeaderArg>, value: string): NonNullable<HeaderArg> {
  if (Array.isArray(arg)) return (Array.isArray(arg[0]) ? [...arg, ["server-timing", value]] : [...arg, "server-timing", value]) as NonNullable<HeaderArg>;
  const own = Object.keys(arg).find((k) => k.toLowerCase() === "server-timing");
  return { ...arg, [own ?? "server-timing"]: own && arg[own] !== undefined ? `${String(arg[own])}, ${value}` : value };
}

/** Calls `before` once, at the last moment when headers can still be added. It may return headers to use instead. */
function beforeHeaders(res: ServerResponse, before: (status: number, headers: HeaderArg) => HeaderArg): void {
  const original = res.writeHead;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    res.writeHead = original;
    try {
      const last = args.length > 1 ? args[args.length - 1] : undefined;
      const instead = before(Number(args[0]), typeof last === "object" && last !== null ? (last as HeaderArg) : undefined);
      if (instead) args[args.length - 1] = instead;
    } catch (err) {
      reportInternalError(err);
    }
    return Reflect.apply(original, this, args) as ServerResponse;
  } as typeof res.writeHead;
}

export function agentTelemetry(opts: NodeAdapterOptions = {}): NodeTelemetryMiddleware {
  let observer: Observer | undefined;
  let mint: ReturnType<typeof createSyncMinter> | undefined;

  const start = (): Observer => {
    const created = createObserver(opts);
    if (created.options.siteSecret) mint = createSyncMinter(created.options.siteSecret);
    if (opts.handleSignals) {
      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        process.once(signal, () => {
          void created.shutdown().finally(() => {
            // Listening for a signal cancels its normal effect, so bring that back unless the app has its own plan.
            if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
          });
        });
      }
    }
    return created;
  };

  const ownRoute = (obs: Observer, req: NodeRequest, res: ServerResponse, view: RequestLike, platform: TrustedPlatformContext): boolean => {
    const route = obs.ownRoute(targetPath(req.originalUrl ?? req.url).split("?")[0]!);
    if (route === "script" && (view.method === "GET" || view.method === "HEAD")) {
      res.writeHead(200, { ...SCRIPT_HEADERS, "content-length": Buffer.byteLength(BEACON_SCRIPT) });
      res.end(view.method === "GET" ? BEACON_SCRIPT : undefined);
      return true;
    }
    if (route !== "events" || view.method !== "POST") return false;
    obs.background(async () => {
      let body: unknown = null;
      try {
        body = await readBody(req, MAX_BEACON_BYTES);
      } finally {
        if (!res.headersSent) res.writeHead(204, { "cache-control": "no-store" });
        if (!res.writableEnded) res.end();
      }
      if (body) obs.record(await obs.observePage({ body, request: view, platform }), platform.waitUntil);
    }, platform);
    return true;
  };

  /** True when the request was one of our own two addresses. */
  const handle = (req: NodeRequest, res: ServerResponse): boolean => {
    try {
      if (!isFirstWatcher(req)) return false;
      const obs = (observer ??= start());
      const target = req.originalUrl ?? req.url;
      const view: RequestLike = {
        method: (req.method ?? "GET").toUpperCase(),
        url: requestUrl(req, target, opts),
        headers: toWebHeaders(req.headers),
        ...(target?.startsWith("/") ? { rawTarget: target } : {}),
        native: req,
      };
      const socket: TrustedPlatformContext = {
        platform: "node",
        ...forwardedClientIp(req.socket?.remoteAddress, view.headers.get("x-forwarded-for"), opts.trustProxy),
        waitUntil: vercelWaitUntil(),
      };
      const platform = resolveEdgeSync(view, socket, obs.options.edge, obs.options.publicHosts, opts.nowMs ?? Date.now, hmacMatches);
      if (ownRoute(obs, req, res, view, platform)) return true;
      watch(obs, req, res, view, platform);
    } catch (err) {
      reportInternalError(err);
    }
    return false;
  };

  const middleware = (req: NodeRequest, res: ServerResponse, next?: (err?: unknown) => void): void => {
    // `next` runs outside our try block: an error of the application is not ours to catch.
    if (!handle(req, res)) next?.();
  };

  const watch = (obs: Observer, req: NodeRequest, res: ServerResponse, view: RequestLike, platform: TrustedPlatformContext): void => {
    let tokenId: string | null = null;
    let contentType: string | null = null;
    beforeHeaders(res, (status, headers) => {
      const set = res.getHeader("content-type");
      contentType = headerFrom(headers, "content-type") ?? (set === undefined ? null : String(set));
      const facts: ResponseFacts = { request: view, status, contentType, platform };
      const token = mint ? obs.tokenFacts(facts) : null;
      if (!mint || !token) return undefined;
      const visit = mint(token, opts.nowMs?.() ?? Date.now());
      tokenId = visit.tokenId;
      // Headers passed to `writeHead` replace those set before, so the token has to be in the right place.
      if (headers && (headerFrom(headers, "server-timing") !== undefined || !res.hasHeader("server-timing"))) return withTiming(headers, visit.serverTiming);
      res.appendHeader("server-timing", visit.serverTiming);
      return undefined;
    });

    // The answer is out before the event is ready, so Vercel has to be told now that there is more to do.
    let finished = () => {};
    platform.waitUntil?.(new Promise<void>((resolve) => void (finished = resolve)));
    let recorded = false;
    // `close` without `finish` means the visitor left before the answer was complete.
    const record = () => {
      if (recorded) return;
      recorded = true;
      obs.background(async () => {
        try {
          const { body } = req;
          const isMcp = body && view.method === "POST" && isMcpRequest(view, canonicalizePath(new URL(view.url).pathname), obs.mcpPaths);
          const mcp = !isMcp ? undefined : !Buffer.isBuffer(body) ? readMcp(body) : body.length <= 65_536 ? readMcp(body.toString("utf8")) : undefined;
          obs.record(await obs.observe({ request: view, status: res.headersSent ? res.statusCode : null, contentType, platform, mcp, tokenId }), platform.waitUntil);
        } finally {
          finished();
        }
      }, platform);
    };
    res.once("finish", record);
    res.once("close", record);
  };

  middleware.flush = async () => observer?.flush();
  middleware.shutdown = async (deadlineMs?: number) => observer?.shutdown(deadlineMs);
  Object.defineProperty(middleware, "stats", { get: () => observer?.stats ?? { queued: 0, delivered: 0, dropped: 0 } });
  return middleware as unknown as NodeTelemetryMiddleware;
}
