/**
 * Cloudflare Workers.
 *
 * ```ts
 * export default withAgentTelemetry<Env>({ fetch: (request, env) => env.ASSETS.fetch(request) });
 * ```
 *
 * Takes a plain object, an instance of a class, or a class that extends `WorkerEntrypoint`. Everything else
 * on it (`scheduled`, `queue`, `email`, your own methods) keeps working. Facts about the client come from
 * `request.cf`, a runtime object, never from headers that anybody can send.
 */

import { warnOnce } from "../detached";
import { cloudflareContext } from "../platform";
import type { TrustedPlatformContext } from "../types";
import { answerOwnRoute, doneWatching, instrument, isFirstWatcher, observerFor, prepare, vercelWaitUntil, withControls, type AdapterOptions, type TelemetryControls, type WaitUntil } from "./shared";

export type CloudflareAdapterOptions = AdapterOptions;

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- also accepts handlers with their own Request type */
type AnyWorkerHandler = { fetch(request: any, env: any, ctx: any): any };
type AnyWorkerClass = abstract new (...args: any[]) => { fetch?(request: any): any };

/** Method syntax, so that this fits `ExportedHandler` from `@cloudflare/workers-types`. */
export interface WorkerHandler<Env> {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike): Response | Promise<Response>;
  scheduled?(controller: any, env: Env, ctx: any): any;
  queue?(batch: any, env: Env, ctx: any): any;
  email?(message: any, env: Env, ctx: any): any;
}

/** An object with the same members, each still running on the original, so that private fields keep working. */
function sameMembers<T extends object>(original: T): T {
  const copy = Object.create(original) as Record<string | symbol, unknown>;
  for (let level: object | null = original; level && level !== Object.prototype; level = Object.getPrototypeOf(level) as object | null) {
    for (const name of Reflect.ownKeys(level)) {
      if (name === "constructor" || Object.hasOwn(copy, name)) continue;
      Object.defineProperty(copy, name, {
        enumerable: true,
        configurable: true,
        get() {
          const member = Reflect.get(original, name) as unknown;
          return typeof member === "function" ? (...args: unknown[]) => Reflect.apply(member, original, args) as unknown : member;
        },
        set: (value: unknown) => void Reflect.set(original, name, value),
      });
    }
  }
  return copy as T;
}

function withoutFetch<T>(worker: T): T {
  warnOnce("no-fetch", "withAgentTelemetry() was given something without a fetch method, so no visit is recorded.");
  return worker;
}

/** Keeps the type of what it is given. */
export function withAgentTelemetry<C extends AnyWorkerClass>(entrypoint: C, opts?: CloudflareAdapterOptions): C & TelemetryControls;
export function withAgentTelemetry<H extends AnyWorkerHandler>(handler: H, opts?: CloudflareAdapterOptions): H & TelemetryControls;
export function withAgentTelemetry<Env = unknown>(handler: WorkerHandler<Env>, opts?: CloudflareAdapterOptions): WorkerHandler<Env> & TelemetryControls;
export function withAgentTelemetry(worker: any, opts: CloudflareAdapterOptions = {}): any {
  const { resolve, controls } = observerFor(opts);

  async function watch(request: Request, env: unknown, ctx: ExecutionContextLike | undefined, run: () => Response | Promise<Response>): Promise<Response> {
    if (!isFirstWatcher(request)) return run();
    try {
      const ready = await prepare(async () => {
        const waitUntil: WaitUntil | undefined = ctx?.waitUntil ? (p) => ctx.waitUntil(p) : vercelWaitUntil();
        const observer = resolve(env, waitUntil);
        const platform: TrustedPlatformContext = {
          platform: "cloudflare",
          // Bun and Deno run `export default { fetch }` as well. There, anybody can send `cf-connecting-ip`.
          ...(cloudflareContext(request) ?? { clientIp: request.headers.get("cf-connecting-ip") ?? undefined, clientIpUnproven: true }),
          waitUntil,
        };
        const proven = await observer.resolveEdge(request, platform);
        return { observer, proven, own: await answerOwnRoute(observer, request, proven) };
      });
      if (!ready) return await run();
      return ready.own ?? (await instrument(ready.observer, request, ready.proven, run));
    } finally {
      doneWatching(request);
    }
  }

  if (typeof worker === "function") {
    if (typeof worker.prototype?.fetch !== "function") return withoutFetch(worker);
    const watched = class extends worker {
      fetch(request: Request): Promise<Response> {
        const { env, ctx } = this as unknown as { env: unknown; ctx?: ExecutionContextLike };
        return watch(request, env, ctx, () => super.fetch(request));
      }
    };
    Object.defineProperty(watched, "name", { value: worker.name });
    return withControls(watched, controls);
  }
  if (typeof worker?.fetch !== "function") return withoutFetch(worker);
  const watched = sameMembers(worker);
  Object.defineProperty(watched, "fetch", {
    enumerable: true,
    configurable: true,
    writable: true,
    value: (request: Request, env: unknown, ctx?: ExecutionContextLike) => watch(request, env, ctx, () => worker.fetch(request, env, ctx)),
  });
  return withControls(watched, controls);
}
/* eslint-enable @typescript-eslint/no-explicit-any */
