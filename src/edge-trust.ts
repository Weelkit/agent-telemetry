/**
 * Using what a CDN in front of this server knows, once it is proven that the CDN sent it.
 *
 * Headers prove nothing by themselves: whoever reaches the server directly can send the same ones. So
 * the operator says how the CDN proves itself, in the `edge` option:
 *
 * - `attested`: your own code at the edge signs its findings (`attestRequest`).
 * - `origin_behind`: a secret header that the CDN sets, a pinned client certificate, or a private network.
 *
 * Not proof: Cloudflare's address ranges and its global origin-pull certificate, which every Cloudflare
 * customer shares.
 */

import { cloudflareHeaderFacts, cloudfrontHeaderFacts } from "./edge";
import { normalizeClientIp } from "./cidr";
import { reportInternalError, warnOnce } from "./detached";
import { matchPublicHost, parsePublicHosts } from "./rfc9421";
import { isStrongSecret, MIN_SECRET_BYTES } from "./token";
import type { RequestLike } from "./observer";
import type { EdgePlatform, EdgeVerdict, TrustChannel, TrustedPlatformContext } from "./types";

export type EdgeFacts = Omit<EdgeVerdict, "platform" | "channel" | "vouched">;

export type EdgeProof =
  /** The CDN sets this header on every request, and replaces a copy sent by a client. */
  | { type: "shared_secret"; header: string; secrets: readonly string[] }
  /** The server cannot be reached except through the CDN. You are vouching for that. */
  | { type: "private_network" }
  /**
   * `verify` gets the runtime's own request object. On Node, use `pinnedCertificate()`. On Workers, look
   * at `request.cf.tlsClientAuth`.
   */
  | { type: "mtls"; verify: (request: unknown) => boolean };

export type EdgeTrust =
  | {
      mode: "attested";
      /** Any of these may have signed, so that a secret can be replaced without a gap. */
      secrets: readonly string[];
      /** Default: the observer's own `publicHosts`. */
      publicHosts?: readonly string[];
    }
  | {
      mode: "origin_behind";
      platform: EdgePlatform;
      proof: EdgeProof;
      /**
       * Cloudflare only: also believe `cf-verified-bot`, `cf-bot-score` and `cf-ja4`. Set it once the managed
       * transform "Add bot protection headers" is on in your zone, because it writes them. Cloudflare does not
       * say what becomes of a client's own copies while it is off. Default false.
       */
      botHeaders?: boolean;
      /**
       * Reads the CDN's headers. Built in for `cloudflare` and `cloudfront`. For CloudFront, your origin
       * request policy has to add the `CloudFront-Viewer-*` headers.
       */
      read?: (headers: Headers) => EdgeFacts;
    };

/** Not `X-Edge-*`: CloudFront removes headers with that beginning before a request reaches the origin. */
export const VERDICT_HEADER = "x-agent-verdict";
export const ATTEST_HEADER = "x-agent-attest";
const MAX_VERDICT = 4096;
const MAX_AGE_SEC = 60;
const encoder = new TextEncoder();

const message = (seconds: number | string, method: string, host: string, target: string, verdict: string) =>
  ["v1", seconds, method.toUpperCase(), host.toLowerCase(), target, verdict].join("\n");

const hmacKey = (secret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);

/** The two headers for a request, for edge runtimes without `Request`. Remove the client's own copies first. */
export async function signEdgeVerdict(
  request: { method: string; url: string },
  verdict: EdgeVerdict,
  secret: string,
  nowMs = Date.now(),
): Promise<Record<typeof VERDICT_HEADER | typeof ATTEST_HEADER, string>> {
  const url = new URL(request.url);
  const seconds = Math.floor(nowMs / 1000);
  const encoded = btoa(String.fromCharCode(...encoder.encode(JSON.stringify(verdict))));
  if (encoded.length > MAX_VERDICT) throw new RangeError("the edge verdict is larger than 4 KB");
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(message(seconds, request.method, url.host, url.pathname + url.search, encoded)));
  const hex = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
  return { [VERDICT_HEADER]: encoded, [ATTEST_HEADER]: `v1;${seconds};${hex}` } as Record<typeof VERDICT_HEADER | typeof ATTEST_HEADER, string>;
}

/**
 * For code at the edge: a copy of the request that carries signed findings for the server behind it.
 * Copies sent by the client are always removed. Never throws.
 *
 * ```ts
 * fetch: async (request, env) =>
 *   fetch(await attestRequest(request, cloudflareVerdict(request.cf, request.headers.get("cf-connecting-ip")), env.EDGE_SECRET))
 * ```
 */
export async function attestRequest(request: Request, verdict: EdgeVerdict, secret: string | undefined): Promise<Request> {
  const out = new Request(request);
  out.headers.delete(VERDICT_HEADER);
  out.headers.delete(ATTEST_HEADER);
  if (!secret || !isStrongSecret(secret)) {
    warnOnce("edge-secret", `attestRequest() needs a secret of at least ${MIN_SECRET_BYTES} bytes, so nothing was signed.`);
    return out;
  }
  try {
    for (const [name, value] of Object.entries(await signEdgeVerdict(request, verdict, secret))) out.headers.set(name, value);
  } catch (err) {
    warnOnce("edge-sign", `The edge verdict could not be signed: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  return out;
}

function text(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v !== "" && v.length <= max ? v : undefined;
}
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined => allowed.find((a) => a === v);

/** Copies the known fields and nothing else, so that odd input cannot make an invalid event. */
export function cleanVerdict(raw: unknown, platform: EdgePlatform | undefined, channel: TrustChannel): EdgeVerdict | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const name = platform ?? oneOf(r.platform, ["cloudflare", "vercel", "fastly", "cloudfront", "akamai", "netlify"] as const);
  if (!name) return null;
  const bot = (typeof r.bot === "object" ? r.bot : null) as Record<string, unknown> | null;
  const auto = (typeof r.automation === "object" ? r.automation : null) as Record<string, unknown> | null;
  const status = oneOf(bot?.status, ["verified", "claimed", "impersonation", "unverified"] as const);
  const score = Number.isInteger(auto?.score) && (auto!.score as number) >= 1 && (auto!.score as number) <= 99 ? (auto!.score as number) : undefined;
  const defined = <T extends object>(o: T): T | undefined => {
    const kept = Object.entries(o).filter(([, v]) => v !== undefined);
    return kept.length > 0 ? (Object.fromEntries(kept) as T) : undefined;
  };
  return {
    platform: name,
    channel,
    ...defined({
      clientIp: normalizeClientIp(text(r.clientIp, 64)),
      asn: Number.isInteger(r.asn) && (r.asn as number) >= 0 ? (r.asn as number) : undefined,
      country: text(r.country, 8),
      ja4: text(r.ja4, 64),
      bot: status && defined({ status, via: oneOf(bot!.via, ["signature", "ip_or_dns", "unspecified"] as const), name: text(bot!.name, 128), category: text(bot!.category, 128) }),
      automation: defined({
        score,
        class: text(auto?.class, 40),
        corporateProxy: typeof auto?.corporateProxy === "boolean" ? auto.corporateProxy : undefined,
        jsDetectionPassed: typeof auto?.jsDetectionPassed === "boolean" ? auto.jsDetectionPassed : undefined,
      }),
    }),
  };
}

function sameText(a: string, b: string): boolean {
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

const CHANNEL = { shared_secret: "shared_secret", private_network: "private_network", mtls: "mtls" } as const;
const READERS: Partial<Record<EdgePlatform, (headers: Headers, botHeaders?: boolean) => EdgeFacts>> = { cloudflare: cloudflareHeaderFacts, cloudfront: cloudfrontHeaderFacts };

/** What is left to do is the HMAC, which Node can do synchronously and other runtimes cannot. */
interface PendingCheck {
  secrets: readonly string[];
  messages: readonly string[];
  signature: string;
  verdict: EdgeVerdict;
}
type EdgeReading = { verdict: EdgeVerdict } | { check: PendingCheck } | { refused: string };

function readEdge(request: RequestLike, trust: EdgeTrust, ownHosts: readonly string[] | undefined, now: () => number): EdgeReading {
  try {
    return readUnguarded(request, trust, ownHosts, now());
  } catch (err) {
    reportInternalError(err); // `read` and `verify` are the operator's own functions.
    return { refused: "reading it failed" };
  }
}

function readUnguarded(request: RequestLike, trust: EdgeTrust, ownHosts: readonly string[] | undefined, nowMs: number): EdgeReading {
  const { headers } = request;
  if (trust.mode === "origin_behind") {
    const { proof } = trust;
    if (proof.type === "shared_secret") {
      const got = headers.get(proof.header);
      const secrets = proof.secrets.filter(isStrongSecret);
      if (secrets.length === 0) return { refused: `the secret for ${proof.header} is shorter than ${MIN_SECRET_BYTES} bytes` };
      if (!got) return { refused: `the header ${proof.header} is missing` };
      if (!secrets.map((s) => sameText(got, s)).some(Boolean)) return { refused: `the header ${proof.header} has the wrong value` };
    } else if (proof.type === "mtls" && !proof.verify(request.native ?? request)) return { refused: "the client certificate is not the pinned one" };
    const verdict = cleanVerdict((trust.read ?? READERS[trust.platform])?.(headers, trust.botHeaders === true) ?? {}, trust.platform, CHANNEL[proof.type]);
    return verdict ? { verdict } : { refused: "the headers could not be read" };
  }

  const secrets = trust.secrets.filter(isStrongSecret);
  const hosts = parsePublicHosts(trust.publicHosts ?? ownHosts);
  if (secrets.length === 0) return { refused: `no secret has at least ${MIN_SECRET_BYTES} bytes` };
  if (hosts.length === 0) return { refused: "publicHosts is not set" };
  const encoded = headers.get(VERDICT_HEADER);
  const [, seconds, signature] = /^v1;(\d{1,12});([0-9a-f]{64})$/.exec(headers.get(ATTEST_HEADER) ?? "") ?? [];
  if (!encoded || !seconds || !signature) return { refused: `the headers ${VERDICT_HEADER} and ${ATTEST_HEADER} are missing or malformed` };
  if (encoded.length > MAX_VERDICT) return { refused: "the verdict is larger than 4 KB" };
  if (Math.abs(nowMs / 1000 - Number(seconds)) > MAX_AGE_SEC) return { refused: "the signature is more than 60 seconds old. Compare both clocks" };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))));
  } catch {
    return { refused: "the verdict cannot be read" };
  }
  const verdict = cleanVerdict(raw, undefined, "attested_header");
  if (!verdict) return { refused: "the verdict cannot be read" };
  const url = new URL(request.url);
  const own = matchPublicHost(url, hosts);
  // A CDN may send its own name for this server as Host. Then the signature has to name one of our hosts.
  const signedFor = own ? [own] : hosts.slice(0, 8);
  return { check: { secrets, signature, verdict, messages: signedFor.map((h) => message(seconds, request.method, h.host, url.pathname + url.search, encoded)) } };
}

/** The platform facts with the proven verdict in them. Without proof, the peer may be the CDN, so its address proves nothing. */
function applyEdge(platform: TrustedPlatformContext, reading: { verdict: EdgeVerdict } | { refused: string }): TrustedPlatformContext {
  if ("refused" in reading) {
    warnOnce("edge-proof", `A request came without valid proof from your CDN: ${reading.refused}. Its headers are ignored.`);
    return { ...platform, clientIpUnproven: true };
  }
  const { verdict } = reading;
  return {
    ...platform,
    edge: verdict,
    clientIp: verdict.clientIp ?? platform.clientIp,
    clientIpUnproven: verdict.clientIp ? undefined : true,
    country: verdict.country ?? platform.country,
    asn: verdict.asn ?? platform.asn,
  };
}

const BAD_SIGNATURE = { refused: "the signature does not match this request" };

/** Never throws, because the application has not run yet when this is awaited. */
export async function resolveEdge(request: RequestLike, platform: TrustedPlatformContext, trust: EdgeTrust | undefined, ownHosts: readonly string[] | undefined, now: () => number): Promise<TrustedPlatformContext> {
  if (!trust) return platform;
  const reading = readEdge(request, trust, ownHosts, now);
  if (!("check" in reading)) return applyEdge(platform, reading);
  const { secrets, messages, signature, verdict } = reading.check;
  const bytes = Uint8Array.from(signature.match(/../g)!, (h) => parseInt(h, 16));
  for (const secret of secrets) {
    const key = await hmacKey(secret, "verify");
    for (const m of messages) if (await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(m))) return applyEdge(platform, { verdict });
  }
  return applyEdge(platform, BAD_SIGNATURE);
}

/** The same without a promise, for runtimes with a synchronous HMAC. */
export function resolveEdgeSync(
  request: RequestLike,
  platform: TrustedPlatformContext,
  trust: EdgeTrust | undefined,
  ownHosts: readonly string[] | undefined,
  now: () => number,
  matches: (secret: string, message: string, signature: string) => boolean,
): TrustedPlatformContext {
  if (!trust) return platform;
  const reading = readEdge(request, trust, ownHosts, now);
  if (!("check" in reading)) return applyEdge(platform, reading);
  const { secrets, messages, signature, verdict } = reading.check;
  const ok = secrets.some((s) => messages.some((m) => matches(s, m, signature)));
  return applyEdge(platform, ok ? { verdict } : BAD_SIGNATURE);
}
