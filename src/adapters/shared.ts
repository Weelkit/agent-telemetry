/** What every adapter built on `Request` and `Response` has in common. */

import type { BatcherOptions } from "../batcher";
import { BEACON_SCRIPT } from "../client/script";
import { attempt, prepare, reportInternalError, warnOnce } from "../detached";
import { createObserver, readMcp, type Observer, type RequestLike } from "../observer";
import { MAX_BEACON_BYTES } from "../page";
import { canonicalizePath, isMcpRequest } from "../hygiene";
import { isVercelRuntime } from "../platform";
import { isHost } from "../request";
import type { McpInfo, ObserverOptions, TelemetryEvent, TrustedPlatformContext } from "../types";

export type AdapterOptions = ObserverOptions & BatcherOptions;
export type WaitUntil = (p: Promise<unknown>) => void;

export const SCRIPT_HEADERS = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "public, max-age=86400",
  "x-content-type-options": "nosniff",
} as const;
export { BEACON_SCRIPT, prepare };

/** True when an object is a per-request Node/Bun/Deno adapter context rather than worker env bindings. */
export function isPerRequestEnv(env: unknown): boolean {
  if (typeof env !== "object" || env === null) return false;
  const e = env as { incoming?: unknown; outgoing?: unknown; remoteAddr?: unknown; requestIP?: unknown };
  return e.incoming !== undefined || e.outgoing !== undefined || e.remoteAddr !== undefined || typeof e.requestIP === "function";
}

/**
 * One observer per environment object on platforms that hand settings to each request, and a single
 * shared one elsewhere. The shared one owns the batch queue, so it must not be created per request.
 */
export function observerFor(opts: AdapterOptions): { resolve(env: unknown, waitUntil: WaitUntil | undefined): Observer; controls: TelemetryControls } {
  let shared: Observer | undefined;
  let latest: Observer | undefined;
  const byEnv = new WeakMap<object, Observer>();
  return {
    resolve(env, waitUntil) {
      const workerEnv = typeof env === "object" && env !== null && !isPerRequestEnv(env) ? env : undefined;
      if (!waitUntil || !workerEnv) return (latest = shared ??= createObserver(opts, workerEnv));
      let observer = byEnv.get(workerEnv);
      if (!observer) byEnv.set(workerEnv, (observer = createObserver(opts, workerEnv)));
      return (latest = observer);
    },
    controls: {
      flush: async () => latest?.flush(),
      shutdown: async (deadlineMs) => latest?.shutdown(deadlineMs),
      get stats() {
        return latest?.stats ?? { queued: 0, delivered: 0, dropped: 0 };
      },
    },
  };
}

/** What every adapter offers beside its middleware. */
export interface TelemetryControls {
  /** Sends everything that is waiting. On platforms with `waitUntil`, every event is sent at once and nothing waits. */
  flush(): Promise<void>;
  /** Sends what is left, for at most `deadlineMs` (default 5000). Await it before the process exits. */
  shutdown(deadlineMs?: number): Promise<void>;
  readonly stats: Observer["stats"];
}

/** Adds them to a middleware. A method of the same name that is already there stays. */
export function withControls<T extends object>(target: T, controls: TelemetryControls): T & TelemetryControls {
  const add = (name: keyof TelemetryControls, property: PropertyDescriptor) => {
    if (!(name in target)) Object.defineProperty(target, name, property);
  };
  add("flush", { value: controls.flush });
  add("shutdown", { value: controls.shutdown });
  add("stats", { get: () => controls.stats });
  return target as T & TelemetryControls;
}

const seen = new WeakSet<object>();

/** False when another middleware already watches this request, or one visit would count twice. */
export function isFirstWatcher(request: object): boolean {
  if (seen.has(request)) {
    warnOnce("mounted-twice", "Telemetry is installed twice on the same requests. The second one does nothing.");
    return false;
  }
  seen.add(request);
  return true;
}

/** Releases an async middleware's watch once its request has finished. */
export function doneWatching(request: object): void {
  seen.delete(request);
}

/**
 * The address from `getClientIp`. If that function gives none, the address the runtime reports may be that of
 * a proxy. It is kept, but nobody is accused or confirmed because of it.
 */
export function ownClientIp(getClientIp: ((request: Request) => string | undefined) | undefined, request: Request): Partial<TrustedPlatformContext> {
  if (!getClientIp) return {};
  const clientIp = attempt(() => getClientIp(request)) || undefined;
  return clientIp ? { clientIp, clientIpUnproven: undefined } : { clientIpUnproven: true };
}

/**
 * Vercel's own `waitUntil`, for frameworks that do not pass it on. Without it, Vercel suspends the function
 * once the response is out, and events on their way are lost. This is where `@vercel/functions` finds it, too.
 */
export function vercelWaitUntil(): WaitUntil | undefined {
  if (!isVercelRuntime()) return undefined;
  const holder = (globalThis as Record<symbol, { get?: () => { waitUntil?: WaitUntil } | undefined } | undefined>)[Symbol.for("@vercel/request-context")];
  const context = attempt(() => holder?.get?.());
  return context?.waitUntil ? (p) => context.waitUntil!(p) : undefined;
}

/**
 * The address as the visitor asked for it. `next start`, and Astro on Node unless `allowedDomains` is
 * set, say `localhost` in `request.url`. The client chooses the Host header, so it only names the site in
 * events. A signature still has to fit one of the `publicHosts`.
 */
export function visibleUrl(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  // Not `url.host = host`: that keeps the old port when the new host has none.
  return host && isHost(host) ? `${url.protocol}//${host}${url.pathname}${url.search}` : url.href;
}

/** Reads at most `max` bytes, then stops. Null when there is more, or when reading fails. */
export async function readLimited(source: { body: ReadableStream<Uint8Array> | null }, max: number): Promise<string | null> {
  if (!source.body) return "";
  const reader = source.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

/**
 * Where an instance may stop after its response, each event is sent at once. A server that keeps running
 * sends one batch at a time, or a slow receiver would make it open one connection per visit. There,
 * `waitUntil` only holds up a shutdown until the last events are out, for at most five seconds.
 */
export function deliver(observer: Observer, event: TelemetryEvent | null, platform: TrustedPlatformContext): void {
  if (!platform.longLived) return observer.record(event, platform.waitUntil);
  if (!event) return;
  observer.record(event);
  if (!platform.waitUntil) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => void (timer = setTimeout(resolve, 5000)));
  platform.waitUntil(Promise.race([observer.flush(), limit]).finally(() => clearTimeout(timer)));
}

/** Answers the SDK's own two addresses: the browser script and its endpoint. Null for anything else. */
export async function answerOwnRoute(
  observer: Observer,
  request: Request,
  platform: TrustedPlatformContext,
  view: RequestLike = request,
): Promise<Response | null> {
  const route = observer.ownRoute(new URL(view.url).pathname);
  if (route === "script" && (request.method === "GET" || request.method === "HEAD")) {
    return new Response(request.method === "GET" ? BEACON_SCRIPT : null, { headers: SCRIPT_HEADERS });
  }
  if (route !== "events" || request.method !== "POST") return null;
  const body = await readLimited(request, MAX_BEACON_BYTES);
  if (body) observer.background(async () => deliver(observer, await observer.observePage({ body, request: view, platform }), platform), platform);
  // The same answer whatever arrived: nothing here helps somebody who is probing.
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** Adds the token without touching the body, so an already compressed page stays intact. */
export function withServerTiming(response: Response, serverTiming: string): Response {
  const out = new Response(response.body, response);
  out.headers.append("server-timing", serverTiming);
  return out;
}

/**
 * Runs the application and records what happened. The visitor never waits for telemetry, except for the
 * fraction of a millisecond it takes to create a visit token.
 */
export async function instrument(
  observer: Observer,
  request: Request,
  platform: TrustedPlatformContext,
  run: () => Response | Promise<Response>,
  view: RequestLike = request,
): Promise<Response> {
  const mcp = attempt((): Promise<McpInfo | undefined> | undefined => {
    if (request.method !== "POST" || !request.body || request.bodyUsed) return undefined;
    if (!isMcpRequest(request, canonicalizePath(new URL(view.url).pathname), observer.mcpPaths)) return undefined;
    // Copied now, because the application consumes the body. Not awaited, so nothing is delayed.
    return readLimited(request.clone(), 65_536).then((body) => (body ? readMcp(body) : undefined));
  });
  const record = (status: number, contentType: string | null, tokenId: string | null) =>
    observer.background(async () => {
      const event = await observer.observe({ request: view, status, contentType, platform, mcp: await mcp, tokenId });
      deliver(observer, event, platform);
    }, platform);

  let response: Response;
  try {
    response = await run();
  } catch (err) {
    record(500, null, null);
    throw err;
  }
  const { status } = response;
  const contentType = response.headers.get("content-type");
  let out = response;
  let tokenId: string | null = null;
  try {
    const token = await observer.mintToken({ request: view, status, contentType, platform });
    if (token) {
      out = withServerTiming(response, token.serverTiming);
      tokenId = token.tokenId;
    }
  } catch (err) {
    reportInternalError(err);
  }
  record(status, contentType, tokenId);
  return out;
}
