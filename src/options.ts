/** Resolves settings from code, the platform's own variables and `process.env`, one setting at a time. */

import { isPublicIp } from "./cidr";
import { warnOnce } from "./detached";
import { parsePublicHosts } from "./rfc9421";
import type { Env, EnvBag, ObserverOptions } from "./types";
import { isStrongSecret, MIN_SECRET_BYTES } from "./token";

function processEnv(): Record<string, string | undefined> {
  try {
    return typeof process !== "undefined" && process.env ? process.env : {};
  } catch {
    return {}; // Deno without --allow-env
  }
}

export interface ResolvedOptions extends ObserverOptions {
  /** Nobody set one. A weak one is a different mistake, with a message of its own. */
  hasNoSecret: boolean;
  publicHosts?: readonly string[];
  /** Undefined means: decide per request, from the host. */
  env?: Env;
  debug: boolean;
}

/** Accepts one value where a list is expected. */
const list = <T>(value: T | readonly T[] | undefined): T[] | undefined => (value === undefined ? undefined : ([value].flat() as T[]));

const HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?$/i;

export function resolveOptions(opts: ObserverOptions = {}, platformEnv?: unknown): ResolvedOptions {
  const own = processEnv();
  const bag = (typeof platformEnv === "object" && platformEnv !== null ? platformEnv : {}) as Record<string, unknown>;
  // Workers bindings may hold objects under any name, so only strings count.
  const read = (key: keyof EnvBag | "VERCEL_ENV" | "NODE_ENV"): string | undefined => {
    for (const v of [bag[key], own[key]]) if (typeof v === "string" && v.trim()) return v.trim();
    return undefined;
  };

  const site = opts.site ?? read("WEELKIT_SITE");
  const hosts = read("WEELKIT_PUBLIC_HOSTS")?.split(",").map((h) => h.trim()).filter(Boolean);
  const debug = read("WEELKIT_DEBUG")?.toLowerCase();

  const publicHosts = list(opts.publicHosts) ?? (hosts?.length ? hosts : site && HOSTNAME_RE.test(site) ? [site] : undefined);
  let siteSecret = opts.siteSecret ?? read("WEELKIT_SITE_SECRET");
  const hasNoSecret = !siteSecret;
  if (siteSecret && !isStrongSecret(siteSecret)) {
    warnOnce(
      "weak-secret",
      `The site secret is shorter than ${MIN_SECRET_BYTES} bytes and could be guessed, so it is ignored: no visit tokens or visitor keys. ` +
        "Create one with: openssl rand -hex 32",
    );
    siteSecret = undefined;
  }

  return {
    ...opts,
    site,
    siteSecret,
    hasNoSecret,
    endpoint: opts.endpoint ?? read("WEELKIT_ENDPOINT"),
    ingestKey: opts.ingestKey ?? read("WEELKIT_INGEST_KEY"),
    previousSiteSecrets: list(opts.previousSiteSecrets)?.filter(isStrongSecret),
    // The host of the request is never used: the client chooses it.
    publicHosts,
    mcpPaths: list(opts.mcpPaths),
    env: opts.env ?? toEnv(read("WEELKIT_ENV")) ?? toEnv(read("VERCEL_ENV")) ?? toEnv(read("NODE_ENV")),
    debug: opts.debug ?? (debug === "1" || debug === "true"),
  };
}

function toEnv(value: string | undefined): Env | undefined {
  if (value === "production" || value === "preview" || value === "development") return value;
  return value === "test" ? "development" : undefined;
}

/**
 * The name of the site and its environment in an event. Clients choose the Host header. So a host that is not
 * one of the `publicHosts` does not become a site of its own, and `Host: localhost` from the internet does not
 * turn a visit into development traffic.
 */
export function placeOf(host: string, clientIp: string | undefined, opts: Pick<ObserverOptions, "site" | "env" | "publicHosts">): { site: string; env: Env } {
  const known = parsePublicHosts(opts.publicHosts ?? []).map((h) => h.host);
  const site = opts.site || (known.length === 0 || known.includes(host.toLowerCase()) ? host : known[0]!);
  const isLocal = isLocalHost(host) && !(clientIp && isPublicIp(clientIp));
  return { site: site.trim().toLowerCase(), env: opts.env ?? (isLocal ? "development" : "production") };
}

export function isLocalHost(host: string): boolean {
  return /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|[\w.-]+\.(?:localhost|local|test))(?::\d+)?$/i.test(host);
}
