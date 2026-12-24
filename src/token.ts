/**
 * Visit tokens, visitor pseudonyms and event ids.
 *
 * A visit token travels to the browser in a `Server-Timing` header and comes back with the page event:
 *
 *   "wk2." + base64url( iv(12) || AES-256-GCM(key, iv, aad = host, flags(1) || pathHash(4) || clientHash(4)) )
 *   iv = unix_time(4) || random(8)
 *
 * It carries what the server saw, so a page event can be judged even when its request event was lost,
 * never sent (a prerendered page) or handled by another process. It is encrypted, so nobody can read how
 * they were classified. It proves that this site answered a request; it cannot prove that a person did
 * the asking.
 *
 * Nothing runs at import time: Workers forbid random numbers there.
 */

import type { Binding } from "./schema";

const PREFIX = "wk2.";
const TOKEN_BYTES = 12 + 9 + 16;
/** A tab may stay open for a day before it is first hidden. Age is reported, not punished. */
const MAX_AGE_SEC = 48 * 3600;
const DAY_SEC = 86_400;
/** Anyone who can guess the secret can turn a visitor key back into an address. */
export const MIN_SECRET_BYTES = 32;

const utf8 = new TextEncoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input) || input.length % 4 === 1) return null;
  const bin = atob(input.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function isStrongSecret(secret: string): boolean {
  return utf8.encode(secret).length >= MIN_SECRET_BYTES;
}

/** Time-ordered UUIDv7 (RFC 9562). */
export function generateUuidV7(nowMs = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);
  const ms = Math.max(0, Math.floor(nowMs));
  view.setUint32(0, Math.floor(ms / 0x10000));
  view.setUint16(4, ms % 0x10000);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What the server saw when it issued the token. */
export interface TokenFacts {
  edgeKind: "browser" | "automated" | "unknown";
  speculative?: boolean;
  /** Issued before the response existed. */
  statusUnknown?: boolean;
  errorPage?: boolean;
}

/** What the token is tied to. A different path or client is reported, not rejected. */
export interface TokenSubject {
  host: string;
  path: string;
  clientIp?: string;
  userAgent: string;
}

const FLAG = { browser: 1, automated: 2, speculative: 4, statusUnknown: 8, errorPage: 16 } as const;

/**
 * Keyed 32-bit hash. Fast and synchronous, because it runs for every page. The result is only ever
 * compared after decryption, so a client gets no chance to search for collisions.
 */
function hash32(seed: DataView, text: string): number {
  let h = seed.getUint32(0);
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    h = (h << 13) | (h >>> 19);
  }
  h ^= seed.getUint32(4);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

const pathHash = (seed: DataView, s: TokenSubject) => hash32(seed, `p${s.path}`);
const clientHash = (seed: DataView, s: TokenSubject) => hash32(seed, `c${s.clientIp ?? ""}|${s.userAgent}`);

/** Shared by the WebCrypto version below and the synchronous one in the Node adapter. */
export function tokenPlaintext(facts: TokenFacts, subject: TokenSubject, seed: DataView): Uint8Array {
  const out = new Uint8Array(9);
  const view = new DataView(out.buffer);
  view.setUint8(
    0,
    (facts.edgeKind === "unknown" ? 0 : FLAG[facts.edgeKind]) |
      (facts.speculative ? FLAG.speculative : 0) |
      (facts.statusUnknown ? FLAG.statusUnknown : 0) |
      (facts.errorPage ? FLAG.errorPage : 0),
  );
  view.setUint32(1, pathHash(seed, subject));
  view.setUint32(5, clientHash(seed, subject));
  return out;
}

export function tokenIv(nowMs: number): Uint8Array {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  new DataView(iv.buffer).setUint32(0, Math.floor(nowMs / 1000));
  return iv;
}

export function tokenAad(host: string): Uint8Array {
  return utf8.encode(host.trim().toLowerCase());
}

export interface VisitToken {
  token: string;
  /** Safe to store and send: it cannot be turned back into the token. */
  tokenId: string;
  /** Value for the `Server-Timing` header. */
  serverTiming: string;
}

export function packToken(iv: Uint8Array, sealed: Uint8Array): VisitToken {
  const raw = new Uint8Array(TOKEN_BYTES);
  raw.set(iv);
  raw.set(sealed, 12);
  const token = PREFIX + bytesToBase64Url(raw);
  return { token, tokenId: bytesToBase64Url(iv), serverTiming: `wk;desc="${token}"` };
}

// ── Keys ────────────────────────────────────────────────────────────────────────────────────────

interface SiteKeys {
  token: CryptoKey;
  seed: DataView;
  visitor: CryptoKey;
  day?: { date: string; key: CryptoKey };
}

/** Labels for the independent keys derived from the site secret. */
export const KEY_LABELS = { token: "wk2", seed: "wk2-bind", visitor: "wk-visitor" } as const;

/** Derived keys, not request data. Finished values only: one Worker request must not await another's promise. */
const keyCache = new Map<string, SiteKeys>();

const hmacKey = (raw: Uint8Array) =>
  crypto.subtle.importKey("raw", raw as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const hmac = async (key: CryptoKey, text: string) => new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(text)));

async function siteKeys(secret: string): Promise<SiteKeys> {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const root = await hmacKey(utf8.encode(secret));
  const [token, seed, visitor] = await Promise.all([hmac(root, KEY_LABELS.token), hmac(root, KEY_LABELS.seed), hmac(root, KEY_LABELS.visitor)]);
  const keys: SiteKeys = {
    token: await crypto.subtle.importKey("raw", token, "AES-GCM", false, ["encrypt", "decrypt"]),
    seed: new DataView(seed.buffer),
    visitor: await hmacKey(visitor),
  };
  if (keyCache.size >= 16) keyCache.clear();
  keyCache.set(secret, keys);
  return keys;
}

// ── Tokens ──────────────────────────────────────────────────────────────────────────────────────

export async function mintVisitToken(secret: string, facts: TokenFacts, subject: TokenSubject, nowMs = Date.now()): Promise<VisitToken> {
  const keys = await siteKeys(secret);
  const iv = tokenIv(nowMs);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: tokenAad(subject.host) as BufferSource },
    keys.token,
    tokenPlaintext(facts, subject, keys.seed) as BufferSource,
  );
  return packToken(iv, new Uint8Array(sealed));
}

type Opened = { iv: Uint8Array; plain: DataView; seed: DataView };

/** Tries each secret. Null when none of them made this token for this host. */
async function openToken(secrets: readonly string[], token: string, host: string): Promise<Opened | null> {
  const raw = token.startsWith(PREFIX) ? base64UrlToBytes(token.slice(PREFIX.length)) : null;
  if (!raw || raw.length !== TOKEN_BYTES) return null;
  const iv = raw.slice(0, 12);
  for (const secret of secrets) {
    const keys = await siteKeys(secret);
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv as BufferSource, additionalData: tokenAad(host) as BufferSource },
        keys.token,
        raw.subarray(12) as BufferSource,
      );
      return { iv, plain: new DataView(plain), seed: keys.seed };
    } catch {
      // Not this one.
    }
  }
  return null;
}

/**
 * Opens a token that came back with a page event. Never throws. `addressKnown`: the address in `subject`
 * is the visitor's own. Otherwise `sameClient` stays open.
 */
export async function readVisitToken(secrets: string | readonly string[], token: string, subject: TokenSubject, nowMs = Date.now(), addressKnown = true): Promise<Binding> {
  const opened = await openToken([secrets].flat(), token, subject.host);
  if (!opened) return { status: "bad" };
  const { iv, plain, seed } = opened;
  // A token from a server whose clock is ahead is genuine all the same, and new.
  const ageSec = Math.max(0, Math.floor(nowMs / 1000) - new DataView(iv.buffer).getUint32(0));
  const expired = ageSec > MAX_AGE_SEC;
  const flags = plain.getUint8(0);
  return {
    status: expired ? "expired" : "ok",
    // The id and the exact age of an old copy would recognise its reader for as long as the copy is kept.
    ...(expired ? { ageSec: ageSec - (ageSec % DAY_SEC) } : { tokenId: bytesToBase64Url(iv), ageSec }),
    edgeKind: flags & FLAG.automated ? "automated" : flags & FLAG.browser ? "browser" : "unknown",
    ...(flags & FLAG.speculative ? { speculative: true } : {}),
    ...(flags & FLAG.statusUnknown ? { statusUnknown: true } : {}),
    ...(flags & FLAG.errorPage ? { errorPage: true } : {}),
    samePath: plain.getUint32(1) === pathHash(seed, subject),
    ...(addressKnown ? { sameClient: plain.getUint32(5) === clientHash(seed, subject) } : {}),
  };
}

/**
 * For `doctor`, which knows the site secret: tells whether the server saw a given address when it made
 * this token. Null when the token was not made with this secret for this host.
 */
export async function tokenAddressCheck(secret: string, token: string, host: string, userAgent: string): Promise<((clientIp: string) => boolean) | null> {
  const opened = await openToken([secret], token, host);
  return opened && ((clientIp) => clientHash(opened.seed, { host, path: "", clientIp, userAgent }) === opened.plain.getUint32(5));
}

/**
 * A pseudonym for one visitor, on one site, for one UTC day. Not anonymous: whoever holds the site
 * secret can recompute it, so keep the secret away from the place where events are stored.
 */
export async function computeVisitorKey(secret: string, nowMs: number, ip: string, userAgent: string, site: string): Promise<string> {
  const keys = await siteKeys(secret);
  const date = new Date(nowMs).toISOString().slice(0, 10);
  const day = keys.day?.date === date ? keys.day : { date, key: await hmacKey(await hmac(keys.visitor, date)) };
  keys.day = day;
  const mac = await hmac(day.key, `${ip}|${userAgent.slice(0, 256)}|${site}`);
  return `k_${bytesToBase64Url(mac.subarray(0, 8))}`;
}
