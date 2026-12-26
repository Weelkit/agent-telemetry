/**
 * Hono, on any runtime: `app.use(agentTelemetry())`.
 *
 * The client address comes from the runtime (`request.cf` on Workers, the socket on Node, Bun and Deno).
 * `X-Forwarded-For` is ignored unless `trustProxy` says how many proxies of your own are in front.
 */

import { cloudflareContext, forwardedClientIp } from "../platform";
import type { TrustedPlatformContext } from "../types";
import { answerOwnRoute, doneWatching, instrument, isFirstWatcher, isPerRequestEnv, observerFor, ownClientIp, prepare, vercelWaitUntil, withControls, type AdapterOptions, type WaitUntil } from "./shared";

export interface HonoAdapterOptions extends AdapterOptions {
  /** Number of proxies you control in front of this server. Default: none. */
  trustProxy?: false | number;
  /** Returns the client address from a source you trust. */
  getClientIp?: (request: Request) => string | undefined;
}

/** The parts of Hono's `Context` that are used. */
export interface HonoContextLike {
  req: { raw: Request };
  res: Response;
  env: unknown;
}

/** The peer address, as each runtime's Hono server exposes it. */
function socketAddress(env: unknown, request: Request): string | undefined {
  const e = env as {
    incoming?: { socket?: { remoteAddress?: string } }; // Node
    requestIP?: (r: Request) => { address?: string } | null; // Bun
    remoteAddr?: { hostname?: string }; // Deno
  } | undefined;
  try {
    return e?.incoming?.socket?.remoteAddress ?? e?.remoteAddr?.hostname ?? e?.requestIP?.(request)?.address ?? undefined;
  } catch {
    return undefined;
  }
}

function executionWaitUntil(c: object): WaitUntil | undefined {
  try {
    const ctx = (c as { executionCtx?: { waitUntil?: WaitUntil } }).executionCtx;
    if (ctx?.waitUntil) return (p) => ctx.waitUntil!(p);
  } catch {
    // Hono's getter throws outside Workers.
  }
  return undefined;
}

export function agentTelemetry(opts: HonoAdapterOptions = {}) {
  const { resolve, controls } = observerFor(opts);
  const middleware = async (c: HonoContextLike, next: () => Promise<void>): Promise<Response | undefined> => {
    const request = c.req.raw;
    if (!isFirstWatcher(request)) {
      await next();
      return undefined;
    }
    try {
      const ready = await prepare(async () => {
        const ctxWaitUntil = executionWaitUntil(c);
        const waitUntil = ctxWaitUntil ?? vercelWaitUntil();
        const observer = resolve(ctxWaitUntil && !isPerRequestEnv(c.env) ? c.env : undefined, waitUntil);
        const platform: TrustedPlatformContext = {
          platform: "hono",
          ...(cloudflareContext(request) ?? forwardedClientIp(socketAddress(c.env, request), request.headers.get("x-forwarded-for"), opts.trustProxy)),
          ...ownClientIp(opts.getClientIp, request),
          waitUntil,
        };
        // On Node, a client certificate belongs to the socket, which only Node's own request object knows.
        const incoming = (c.env as { incoming?: { socket?: unknown } } | undefined)?.incoming;
        const native = incoming?.socket ? incoming : request;
        const proven = await observer.resolveEdge({ method: request.method, url: request.url, headers: request.headers, native }, platform);
        return { observer, proven, own: await answerOwnRoute(observer, request, proven) };
      });
      if (!ready) {
        await next();
        return undefined;
      }
      if (ready.own) return ready.own;
      const before = await instrument(ready.observer, request, ready.proven, async () => {
        await next();
        return c.res;
      });
      if (before !== c.res) {
        // Assigning over an existing response makes Hono copy the old headers on top of the new ones.
        (c as { res: Response | undefined }).res = undefined;
        c.res = before;
      }
      return undefined;
    } finally {
      doneWatching(request);
    }
  };
  return withControls(middleware, controls);
}
