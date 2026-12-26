/**
 * Public-key cache for allowlisted Web Bot Auth signers.
 *
 * Rules, from draft-ietf-webbotauth-httpsig-protocol-01 (sections 5.5, 6.7, 6.8, 6.10):
 * - One fetch at a time per signer, whatever arrives. An invented key id causes at most one refresh
 *   a minute, so the SDK cannot be used to flood a signer.
 * - A failed refresh NEVER evicts keys that worked. They stay usable for 24 hours past expiry.
 * - A successful refresh that no longer lists a key does remove it. So does an empty list, which is how a
 *   signer withdraws all of its keys.
 * - A key outside its own `nbf` and `exp` is not found. Its owner may have renewed it since our copy was made,
 *   so that is a reason to ask again and never proof of a forgery.
 * - Redirects are not followed and only status 200 counts. `redirect: "manual"` is used because
 *   Workers rejects `"error"` on compatibility dates before 2026-12-22.
 */

import { runDetached } from "./detached";
import { FETCH_TIMEOUT_MS, readCapped, withTimeout } from "./download";
import type { SignerEntry } from "./registry";
import { bytesToBase64Url } from "./token";

export interface JwkKey {
  kty?: string;
  crv?: string;
  x?: string;
  kid?: string;
  use?: string;
  nbf?: number;
  exp?: number;
}

export interface VerificationKey {
  x: string;
  kid?: string;
  /** RFC 7638 thumbprint, always computed here and never taken from the directory. */
  thumbprint: string;
  nbfSec?: number;
  expSec?: number;
}

export type KeyFetcher = (url: string) => Promise<Response>;

export type KeyLookup =
  | { state: "found"; keys: VerificationKey[]; keyset: "fresh" | "stale"; fetchedAtMs: number }
  | { state: "unknown_key"; keyset: "fresh" | "stale"; fetchedAtMs: number }
  | { state: "unavailable" };

interface CacheEntry {
  keys: VerificationKey[] | null;
  fetchedAtMs: number;
  freshUntilMs: number;
  /** Start time of the most recent attempt, successful or not. */
  lastAttemptMs: number;
  inFlight: Promise<void> | null;
  failures: number;
  retryAtMs: number;
}

const MIN_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
const POLICY_TTL_MS = 10 * 60_000;
const MAX_STALE_MS = 24 * 60 * 60_000;
const UNKNOWN_KEY_REFRESH_MS = 60_000;
const CLOCK_SKEW_SEC = 300;
const EXPIRY_GRACE_SEC = 30;
const MAX_BACKOFF_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_DIRECTORY_BYTES = 64 * 1024;
const MAX_KEYS = 32;
const MAX_RAW_KEYS = 128;
const ACCEPTED_MEDIA_TYPES = new Set([
  "application/http-message-signatures-directory+json",
  "application/jwk-set+json",
  "application/json",
]);
/** RFC 9421 appendix B.1.4. Its private key is public, so it must never verify anything. */
const PUBLISHED_TEST_KEYS = new Set(["JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs"]);

/**
 * The points of small order on the curve, without their sign bit. For such a "key", anybody can make a
 * signature that some implementations accept (seen on Bun and Deno), without knowing a private key.
 */
const SMALL_ORDER_KEYS = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

function hasSmallOrder(x: string): boolean {
  const bytes = Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  bytes[31]! &= 0x7f;
  return SMALL_ORDER_KEYS.has(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));
}

const defaultFetcher: KeyFetcher = (url) =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

/** RFC 7638 thumbprint of an Ed25519 public key. */
export async function ed25519Thumbprint(x: string): Promise<string> {
  const canonical = new TextEncoder().encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", canonical)));
}

/** Some signers publish `nbf`/`exp` in milliseconds. */
function toSeconds(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return v > 1e11 ? Math.floor(v / 1000) : v;
}

export async function normalizeKeys(raw: unknown): Promise<VerificationKey[]> {
  if (!Array.isArray(raw)) return [];
  const out: VerificationKey[] = [];
  for (const jwk of raw.slice(0, MAX_RAW_KEYS) as JwkKey[]) {
    if (out.length >= MAX_KEYS) break;
    if (!jwk || typeof jwk !== "object" || jwk.kty !== "OKP" || jwk.crv !== "Ed25519") continue;
    if (typeof jwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x)) continue;
    if (PUBLISHED_TEST_KEYS.has(jwk.x) || hasSmallOrder(jwk.x)) continue;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    out.push({
      x: jwk.x,
      kid: typeof jwk.kid === "string" ? jwk.kid : undefined,
      thumbprint: await ed25519Thumbprint(jwk.x),
      nbfSec: toSeconds(jwk.nbf),
      expSec: toSeconds(jwk.exp),
    });
  }
  return out;
}

/** How long an answer is good for: until it is stale, or until the first of its keys runs out. */
function ttlMs(res: Response, keys: readonly VerificationKey[], nowMs: number): number {
  const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
  const maxAge = /(?:^|[\s,])max-age=(\d{1,9})/.exec(cc);
  // A cache on the way says with `Age` how much of the time has already passed.
  const age = /^\s*(\d{1,9})\s*$/.exec(res.headers.get("age") ?? "");
  const base = cc.includes("no-store") || !maxAge ? POLICY_TTL_MS : (Number(maxAge[1]) - Number(age?.[1] ?? 0)) * 1000;
  if (base <= 0) return 0;
  const runsOut = keys.map((k) => (k.expSec ?? Infinity) * 1000 - nowMs).filter((ms) => ms > 0);
  const clamped = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.min(base, ...runsOut)));
  return clamped * (0.9 + Math.random() * 0.2); // spreads refreshes from many isolates
}

function retryAfterMs(res: Response | undefined, nowMs: number): number {
  const raw = res?.headers.get("retry-after");
  if (!raw) return 0;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - nowMs;
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : 0;
}

export class SignerKeyStore {
  /** Keyed by directory URL. Only allowlisted signers reach this class, so it cannot grow unbounded. */
  private readonly entries = new Map<string, CacheEntry>();

  private entry(signer: SignerEntry): CacheEntry {
    let e = this.entries.get(signer.directoryUrl);
    if (!e) {
      e = { keys: null, fetchedAtMs: 0, freshUntilMs: 0, lastAttemptMs: -Infinity, inFlight: null, failures: 0, retryAtMs: 0 };
      this.entries.set(signer.directoryUrl, e);
    }
    return e;
  }

  clear(): void {
    this.entries.clear();
  }

  /** Loads keys directly. For tests and for keys fetched at build time. */
  async prime(signer: SignerEntry, jwks: JwkKey[], ttl = POLICY_TTL_MS, nowMs = Date.now()): Promise<void> {
    const e = this.entry(signer);
    e.keys = await normalizeKeys(jwks);
    e.fetchedAtMs = nowMs;
    e.freshUntilMs = nowMs + ttl;
    e.lastAttemptMs = nowMs;
    e.failures = 0;
    e.retryAtMs = 0;
  }

  lookup(signer: SignerEntry, keyid: string, nowMs: number): KeyLookup {
    const e = this.entry(signer);
    if (!e.keys || nowMs > e.freshUntilMs + MAX_STALE_MS) return { state: "unavailable" };
    const keyset = nowMs <= e.freshUntilMs ? "fresh" : "stale";
    const nowSec = nowMs / 1000;
    const isCurrent = (k: VerificationKey) => nowSec >= (k.nbfSec ?? 0) - CLOCK_SKEW_SEC && nowSec <= (k.expSec ?? Infinity) + EXPIRY_GRACE_SEC;
    const keys = e.keys.filter((k) => (k.thumbprint === keyid || (signer.kidMode === "label" && k.kid === keyid)) && isCurrent(k));
    return keys.length > 0
      ? { state: "found", keys, keyset, fetchedAtMs: e.fetchedAtMs }
      : { state: "unknown_key", keyset, fetchedAtMs: e.fetchedAtMs };
  }

  /**
   * Starts a refresh if one is allowed now. Returns the promise to await, or null when nothing was
   * started. A refresh already running for another request is only shared where that is safe: Workers
   * forbids waiting on another request's I/O, and there `waitUntil` is always present.
   */
  refresh(
    signer: SignerEntry,
    nowMs: number,
    fetcher: KeyFetcher = defaultFetcher,
    waitUntil?: (p: Promise<unknown>) => void,
  ): Promise<void> | null {
    const e = this.entry(signer);
    if (e.inFlight && nowMs - e.lastAttemptMs < FETCH_TIMEOUT_MS * 2) return waitUntil ? null : e.inFlight;
    if (nowMs < e.retryAtMs) return null;
    // Covers invented key ids, keys that have run out, and any other reason to ask again right after an answer.
    if (e.keys && nowMs - e.lastAttemptMs < UNKNOWN_KEY_REFRESH_MS) return null;

    e.lastAttemptMs = nowMs;
    const p: Promise<void> = runDetached(async () => {
      try {
        await this.load(signer, e, nowMs, fetcher);
      } finally {
        if (e.inFlight === p) e.inFlight = null;
      }
    }, waitUntil);
    e.inFlight = p;
    return p;
  }

  private async load(signer: SignerEntry, e: CacheEntry, nowMs: number, fetcher: KeyFetcher): Promise<void> {
    let res: Response | undefined;
    try {
      res = await withTimeout(fetcher(signer.directoryUrl));
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`status ${res.status}`);
      }
      const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!ACCEPTED_MEDIA_TYPES.has(type)) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`content type ${type || "missing"}`);
      }
      const body = JSON.parse(await withTimeout(readCapped(res, MAX_DIRECTORY_BYTES))) as { keys?: unknown };
      if (!Array.isArray(body?.keys)) throw new Error("no list of keys");
      e.keys = await normalizeKeys(body.keys);
      e.fetchedAtMs = nowMs;
      e.freshUntilMs = nowMs + ttlMs(res, e.keys, nowMs);
      e.failures = 0;
      e.retryAtMs = 0;
    } catch {
      // Keep whatever keys we had (section 6.10) and back off: 30 s, 60 s, ... 5 min.
      e.failures++;
      const backoff = Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** (e.failures - 1));
      e.retryAtMs = nowMs + Math.max(backoff, retryAfterMs(res, nowMs));
    }
  }
}

/** Shared by every request in this process or isolate. Holds public keys only. */
export const defaultKeyStore = new SignerKeyStore();
