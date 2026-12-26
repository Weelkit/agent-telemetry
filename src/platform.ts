/**
 * Platform proof. A request header says nothing about where the code is running, so adapters may
 * read platform headers only after the runtime itself has shown which platform this is.
 */

import { cloudflareVerdict, type CloudflareCf } from "./edge";
import type { EdgeVerdict } from "./schema";

/** True when Vercel's own runtime variable is set. It cannot be influenced by a request. */
export function isVercelRuntime(): boolean {
  try {
    return typeof process !== "undefined" && process.env?.VERCEL === "1";
  } catch {
    return false;
  }
}

/**
 * A host that may stop the process as soon as a response is out, by a variable that the host itself sets.
 * Netlify Functions run on AWS Lambda and may also set `NETLIFY`; Vercel without `waitUntil` stops after responding.
 */
export function pausingHost(): "AWS Lambda" | "Cloud Run" | "Netlify" | "Vercel" | undefined {
  try {
    const env = typeof process !== "undefined" ? process.env : undefined;
    if (env?.AWS_LAMBDA_FUNCTION_NAME) return "AWS Lambda";
    if (env?.K_SERVICE) return "Cloud Run";
    if (env?.NETLIFY && env.NETLIFY !== "false" && env.NETLIFY !== "0") return "Netlify";
    if (env?.VERCEL === "1") return "Vercel";
    return undefined;
  } catch {
    return undefined; // Deno without --allow-env
  }
}

/** `process`, found without naming it: Next.js warns about every `process.on` it sees in edge code. */
export function nodeProcess(): NodeJS.Process | undefined {
  return (globalThis as { process?: NodeJS.Process }).process;
}

/** The parts of `request.cf` exist only on Cloudflare: a client cannot add a property to a Request object. */
export function cloudflareContext(request: Request): { clientIp?: string; country?: string; asn?: number; edge: EdgeVerdict } | null {
  const cf = (request as Request & { cf?: CloudflareCf }).cf;
  if (!cf || typeof cf !== "object") return null;
  const clientIp = request.headers.get("cf-connecting-ip") ?? undefined;
  return { clientIp, country: cf.country, asn: typeof cf.asn === "number" ? cf.asn : undefined, edge: cloudflareVerdict(cf, clientIp) };
}

/**
 * Picks the client address from `X-Forwarded-For`, counting `trustProxy` entries from the right: those
 * are the ones our own proxies wrote. Everything further left was sent by the client.
 */
export function forwardedClientIp(socketIp: string | undefined, forwardedFor: string | null | undefined, trustProxy: false | number | undefined): { clientIp?: string; clientIpUnproven?: true } {
  if (!trustProxy || trustProxy < 1) return { clientIp: socketIp };
  const hops = (forwardedFor ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (hops.length === 0) return { clientIp: socketIp };
  // Fewer entries than proxies: the request did not pass through all of them.
  if (hops.length < trustProxy) return { clientIp: hops[0], clientIpUnproven: true };
  return { clientIp: hops[hops.length - trustProxy] };
}
