/**
 * Astro middleware for pages rendered on demand.
 *
 * ```ts
 * // src/middleware.ts
 * export const onRequest = agentTelemetry();
 * ```
 *
 * If your 404 page is prerendered, as in most sites that are mainly static, Astro answers every address it does
 * not know with that page and never asks the middleware. Then give it the script's two addresses as routes:
 *
 * ```ts
 * // astro.config.mjs
 * export default defineConfig({ integrations: [agentTelemetryRoutes()] });
 * ```
 *
 * On Cloudflare with Astro 6 or later, settings are no longer on `locals`, so pass them:
 * `import { env } from "cloudflare:workers"; export const onRequest = agentTelemetry({ env });`
 *
 * `Astro.clientAddress` counts as proof only on Cloudflare or Vercel, or with `trustClientAddress`:
 * Astro 5 on Node repeats whatever the client sent in `X-Forwarded-For`.
 */

import { warnOnce } from "../detached";
import { cleanPrefix } from "../observer";
import { cloudflareContext, isVercelRuntime } from "../platform";
import type { TrustedPlatformContext } from "../types";
import { answerOwnRoute, doneWatching, instrument, isFirstWatcher, observerFor, prepare, vercelWaitUntil, visibleUrl, withControls, type AdapterOptions, type WaitUntil } from "./shared";

export interface AstroAdapterOptions extends Omit<AdapterOptions, "env"> {
  /** Runtime settings, needed on Cloudflare with Astro 6 or later. To name the environment instead, set WEELKIT_ENV. */
  env?: unknown;
  /** Set when a proxy you control guarantees that `Astro.clientAddress` is the real client address. */
  trustClientAddress?: boolean;
}

/** The parts of Astro's `APIContext` that are used. */
export interface AstroContextLike {
  request: Request;
  isPrerendered?: boolean;
  readonly clientAddress?: string;
  locals?: object;
}

interface CloudflareLocals {
  cfContext?: { waitUntil?: WaitUntil };
  runtime?: { ctx?: { waitUntil?: WaitUntil }; env?: unknown };
}

/** Astro throws from getters: `clientAddress` on prerendered pages, `locals.runtime.*` since version 6. */
function peek<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function agentTelemetry(opts: AstroAdapterOptions = {}) {
  const { env: platformEnv, trustClientAddress, ...rest } = opts;
  const { resolve, controls } = observerFor(rest);
  /** Astro runs the middleware again to render an error page for the same request. */
  const seen = new WeakSet<Request>();
  /** `Astro.rewrite()` runs it again inside the first run, with a new request but the same `locals`. */
  const running = new WeakSet<object>();

  const middleware = async (context: AstroContextLike, next: () => Promise<Response>): Promise<Response> => {
    const { request } = context;
    const locals = context.locals as (CloudflareLocals & object) | undefined;
    if (seen.has(request) || (locals && running.has(locals)) || !isFirstWatcher(request)) return next();

    try {
      const ready = await prepare(async () => {
        const ctx = peek(() => locals?.cfContext) ?? peek(() => locals?.runtime?.ctx);
        const waitUntil: WaitUntil | undefined = ctx?.waitUntil ? (p) => ctx.waitUntil!(p) : vercelWaitUntil();
        const observer = resolve(platformEnv ?? peek(() => locals?.runtime?.env), waitUntil);
        if (context.isPrerendered) {
          // For real pages this runs while the site is built, and Astro warns about every header that is read then.
          if (!observer.ownRoute(new URL(request.url).pathname)) return undefined;
          // `astro dev` asks us even when the 404 page is prerendered. The finished site would not.
          warnOnce("astro-404", "Your 404 page is prerendered, so the finished site will not serve the browser script. Add agentTelemetryRoutes() from @weelkit/agent-telemetry/astro to `integrations` in your Astro config.");
        }
        const platform: TrustedPlatformContext = {
          platform: "astro",
          ...(cloudflareContext(request) ?? {
            clientIp: peek(() => context.clientAddress) || undefined,
            clientIpUnproven: !(trustClientAddress || ctx || isVercelRuntime()),
          }),
          waitUntil,
        };
        const view = { method: request.method, url: visibleUrl(request), headers: request.headers, native: request };
        const proven = await observer.resolveEdge(view, platform);
        return { observer, view, proven, own: await answerOwnRoute(observer, request, proven, view) };
      });
      if (!ready) return await next();
      if (ready.own) return ready.own;
      if (context.isPrerendered) return await next();
      seen.add(request);
      if (locals) running.add(locals);
      try {
        return await instrument(ready.observer, request, ready.proven, next, ready.view);
      } finally {
        if (locals) running.delete(locals);
      }
    } finally {
      doneWatching(request);
    }
  };
  return withControls(middleware, controls);
}

/** The parts of Astro's `AstroIntegration` that are used. */
export interface AstroRoutesIntegration {
  name: string;
  hooks: { "astro:config:setup": (setup: { injectRoute: (route: { pattern: string; entrypoint: string; prerender: boolean }) => void }) => void };
}

/** For `integrations` in your Astro config, if your 404 page is prerendered. The middleware still does all the work. */
export function agentTelemetryRoutes({ beaconPrefix }: Pick<AstroAdapterOptions, "beaconPrefix"> = {}): AstroRoutesIntegration {
  return {
    name: "@weelkit/agent-telemetry",
    hooks: {
      "astro:config:setup": ({ injectRoute }) => {
        for (const file of ["b.js", "e"]) injectRoute({ pattern: `${cleanPrefix(beaconPrefix)}/${file}`, entrypoint: "@weelkit/agent-telemetry/astro", prerender: false });
      },
    },
  };
}

/** What Astro calls for those two routes when the middleware has not answered, because it is missing or `beacon` is off. */
export const ALL = (): Response => new Response("Not found", { status: 404 });
