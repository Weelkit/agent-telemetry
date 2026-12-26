/**
 * Next.js: `proxy.ts` (16 and later) or `middleware.ts` (15 and earlier).
 *
 * ```ts
 * export { proxy } from "@weelkit/agent-telemetry/next";
 * ```
 *
 * Already have a proxy? Wrap it: `export const proxy = withTelemetry(myProxy)`.
 *
 * - A proxy runs before the page exists, so `status` is null, except for answers it gives itself.
 * - `x-real-ip` and `x-vercel-*` are read only when `VERCEL=1` proves where the code runs.
 * - `x-vercel-bot-*` is ignored even there, unless `vercelBotHeaders` says otherwise: Vercel sends it on
 *   Priority projects only, and does not promise to remove a client's own copy elsewhere.
 */

import { vercelVerdict } from "../edge";
import type { RequestLike } from "../observer";
import { forwardedClientIp, isVercelRuntime } from "../platform";
import type { TrustedPlatformContext } from "../types";
import { answerOwnRoute, deliver, doneWatching, isFirstWatcher, observerFor, ownClientIp, prepare, visibleUrl, withControls, withServerTiming, type AdapterOptions, type TelemetryControls } from "./shared";

export interface NextAdapterOptions extends AdapterOptions {
  /** Where this app runs. Default `"auto"`: Vercel when `VERCEL=1`, otherwise self-hosted. */
  platform?: "auto" | "vercel" | "self_hosted";
  /**
   * Set `"priority_project"` only on a Vercel Priority project where you have checked that a copy sent
   * by a client does not reach the app. Default `"ignore"`.
   */
  vercelBotHeaders?: "ignore" | "priority_project";
  /** Self-hosted: number of proxies you control in front of Next.js. Default: none. */
  trustProxy?: false | number;
  /** Self-hosted: returns the client address from a source you trust. */
  getClientIp?: (request: Request) => string | undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- accepts NextRequest and NextFetchEvent without importing Next
type NextHandler = (request: any, event: any) => unknown;

export function withTelemetry<H extends NextHandler>(handler: H, opts: NextAdapterOptions = {}): ((...args: Parameters<H>) => Promise<Response>) & TelemetryControls {
  const { resolve, controls } = observerFor(opts);
  const watched = async (...args: Parameters<H>): Promise<Response> => {
    const [request, event] = args as unknown as [Request, { waitUntil?: (p: Promise<unknown>) => void } | undefined];
    if (!isFirstWatcher(request)) {
      const result = await handler(request, event);
      return result instanceof Response ? result : new Response(null, { headers: { "x-middleware-next": "1" } });
    }
    try {
      const ready = await prepare(async () => {
        const waitUntil = event?.waitUntil ? (p: Promise<unknown>) => event.waitUntil!(p) : undefined;
        const observer = resolve(undefined, waitUntil);
        const view: RequestLike = { method: request.method, url: visibleUrl(request), headers: request.headers, native: request };
        const onVercel = opts.platform === "vercel" || (opts.platform !== "self_hosted" && isVercelRuntime());
        const edge = onVercel ? vercelVerdict(request.headers, opts.vercelBotHeaders === "priority_project") : undefined;
        const facts: TrustedPlatformContext = {
          platform: onVercel ? "vercel" : "generic",
          ...(edge
            ? { clientIp: edge.clientIp, country: edge.country, edge }
            : // Next.js does not expose the socket, so without a proxy count there is no address at all.
              opts.trustProxy
              ? forwardedClientIp(undefined, request.headers.get("x-forwarded-for"), opts.trustProxy)
              : {}),
          ...ownClientIp(opts.getClientIp, request),
          waitUntil,
          ...(onVercel ? {} : { longLived: true as const }),
        };
        const platform = await observer.resolveEdge(view, facts);
        return { observer, view, platform, own: await answerOwnRoute(observer, request, platform, view) };
      });
      if (ready?.own) return ready.own;

      const result = await handler(request, event);
      let response = result instanceof Response ? result : new Response(null, { headers: { "x-middleware-next": "1" } });
      if (!ready) return response;
      const { observer, view, platform } = ready;
      const passedOn = response.headers.has("x-middleware-next") || response.headers.has("x-middleware-rewrite");
      const status = passedOn ? null : response.status;
      const contentType = passedOn ? null : response.headers.get("content-type");
      const token = await prepare(() => observer.mintToken({ request: view, status, contentType, platform }));
      if (token) {
        try {
          response.headers.append("server-timing", token.serverTiming);
        } catch {
          response = withServerTiming(response, token.serverTiming); // Response.redirect() has fixed headers.
        }
      }
      observer.background(async () => {
        deliver(observer, await observer.observe({ request: view, status, contentType, platform, tokenId: token?.tokenId }), platform);
      }, platform);
      return response;
    } finally {
      doneWatching(request);
    }
  };
  return withControls(watched, controls);
}

export function createNextProxy(opts: NextAdapterOptions = {}): ((request: Request, event?: unknown) => Promise<Response>) & TelemetryControls {
  return withTelemetry((_request: Request, _event?: unknown) => undefined, opts);
}

/** Ready to export from `proxy.ts`. Settings come from WEELKIT_* variables. */
export const proxy = createNextProxy();

/** The same, under the name `middleware.ts` needs. */
export const middleware = proxy;
