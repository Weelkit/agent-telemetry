/**
 * Web Bot Auth verifier: RFC 9421 HTTP Message Signatures as profiled by
 * draft-ietf-webbotauth-httpsig-protocol-01. The draft is unfinished, so every wire detail lives in
 * this module.
 *
 * Invariants:
 * - A signature counts only if it was made for one of the operator's own `publicHosts`. The host a
 *   request claims in its `Host` header proves nothing: without this check, a signature an agent made
 *   for another website could be replayed here.
 * - Trust comes from the signer allowlist. Nothing the sender names is ever fetched.
 * - Never throws. The result is `verified`, `invalid` or `unverified`, with a reason. `invalid` is an
 *   accusation, so it needs a broken Web Bot Auth signature, or a check that failed with a current key. What we
 *   cannot check is `unverified`, and a signature for another purpose is none of our business.
 * - Checks run cheapest first, and nothing is fetched until the host and signer checks have passed.
 */

import { reportInternalError } from "./detached";
import { defaultKeyStore, type KeyFetcher, type SignerKeyStore, type VerificationKey } from "./keys";
import { findSigner, normalizeAgentUrl, type SignerEntry } from "./registry";
import { parseSfDictionary, parseSfItem, serializeSfItem, serializeSfMember, type SfInnerList, type SfItem, type SfMember } from "./rfc8941";
import { bytesToBase64Url } from "./token";
import type { SignatureEvidence, SignatureReason, WebBotAuthCheckResult } from "./types";

export interface ParsedWebBotSignature {
  label: string;
  components: SfItem[];
  /** Strictly re-serialized component list and parameters (RFC 9421 section 3.2 step 7). */
  signatureParams: string;
  created?: number;
  expires?: number;
  keyid?: string;
  alg?: string;
  tag?: string;
  nonce?: string;
}

export interface ParsedSignatureAgent {
  /** Dictionary key (`g="https://..."`), or undefined for the legacy string form. */
  key?: string;
  /** Normalized URL without query or fragment. An origin has no trailing slash. */
  url: string;
}

const TAG = "web-bot-auth";
const MAX_SIGNATURE_HEADER_BYTES = 8 * 1024;
const MAX_SIGNATURES = 4;
const MAX_COMPONENTS = 32;
const MAX_VALIDITY_WINDOW_SEC = 24 * 60 * 60;
const MAX_CLOCK_SKEW_SEC = 300;
const EXPIRY_GRACE_SEC = 30;
const FIELD_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const DERIVED = new Set(["@authority", "@method", "@path", "@query", "@target-uri", "@scheme"]);

/** Splits top-level comma-separated SF members outside quoted strings (for proxy-merged `Signature-Agent` headers). */
function splitSfMembers(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuote = false;
    } else if (ch === '"') {
      inQuote = true;
    } else if (ch === ",") {
      parts.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(raw.slice(start).trim());
  return parts;
}

/** Parses both deployed shapes: a dictionary of URLs (the draft, Google) and one string (OpenAI). */
export function parseSignatureAgents(raw: string | null): ParsedSignatureAgent[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('"')) {
    const item = parseSfItem(trimmed);
    if (item) {
      if (item.item.type !== "string" || item.params.size > 0) return [];
      const url = normalizeAgentUrl(item.item.value);
      return url ? [{ url }] : [];
    }
  }
  const dict = parseSfDictionary(trimmed);
  if (dict) {
    const out: ParsedSignatureAgent[] = [];
    for (const [key, member] of dict.entries()) {
      // The draft says members with parameters MUST be ignored.
      if (member.kind !== "item" || member.item.type !== "string" || member.params.size > 0) continue;
      const url = normalizeAgentUrl(member.item.value);
      if (url) out.push({ key, url });
    }
    return out;
  }
  // If proxies merged a bare string form and a dictionary form in one header, parse each member cleanly.
  const parts = splitSfMembers(trimmed);
  if (parts.length <= 1 || parts.some((p) => !p)) return [];
  const out: ParsedSignatureAgent[] = [];
  for (const part of parts) {
    if (part.startsWith('"')) {
      const item = parseSfItem(part);
      if (!item || item.item.type !== "string") return [];
      if (item.params.size > 0) continue;
      const url = normalizeAgentUrl(item.item.value);
      if (url) out.push({ url });
    } else {
      const d = parseSfDictionary(part);
      if (!d || d.size !== 1) return [];
      for (const [key, member] of d.entries()) {
        if (member.kind !== "item" || member.item.type !== "string" || member.params.size > 0) continue;
        const url = normalizeAgentUrl(member.item.value);
        if (url) out.push({ key, url });
      }
    }
  }
  return out;
}

function toParsedSignature(label: string, list: SfInnerList): ParsedWebBotSignature {
  const int = (name: string) => {
    const p = list.params.get(name);
    return p?.type === "integer" ? p.value : undefined;
  };
  const str = (name: string) => {
    const p = list.params.get(name);
    return p?.type === "string" ? p.value : undefined;
  };
  return {
    label,
    components: list.items,
    signatureParams: serializeSfMember(list),
    created: int("created"),
    expires: int("expires"),
    keyid: str("keyid"),
    alg: str("alg"),
    tag: str("tag"),
    nonce: str("nonce"),
  };
}

/** Parses `Signature-Input`. Members that are not a list of strings are skipped. */
export function parseSignatureInputs(headerVal: string): ParsedWebBotSignature[] {
  const out: ParsedWebBotSignature[] = [];
  for (const [label, member] of parseSfDictionary(headerVal)?.entries() ?? []) {
    if (member.kind !== "inner_list" || member.items.length === 0) continue;
    if (!member.items.every((it) => it.item.type === "string")) continue;
    out.push(toParsedSignature(label, member));
  }
  return out;
}

export function parseSignatureBytes(headerVal: string, label: string): Uint8Array | null {
  const member = parseSfDictionary(headerVal)?.get(label);
  return member?.kind === "item" && member.item.type === "binary" ? member.item.value : null;
}

/** The parts of a request that a signature can cover. */
export interface SignedRequestView {
  method: string;
  /** Public scheme and host, taken from the operator's configuration rather than from the request. */
  scheme: string;
  authority: string;
  /** Path and query exactly as sent, when the runtime exposes them. */
  target: string;
  headers: Headers;
}

export function buildSignatureBase(
  req: SignedRequestView,
  components: readonly SfItem[],
  signatureParams: string,
): { ok: true; base: string } | { ok: false; reason: SignatureReason } {
  if (components.length === 0 || components.length > MAX_COMPONENTS) return { ok: false, reason: "too-many-components" };
  const lines: string[] = [];
  const seen = new Set<string>();
  const dictionaries = new Map<string, Map<string, SfMember> | null>(); // parse each header once
  const qIdx = req.target.indexOf("?");
  const path = (qIdx === -1 ? req.target : req.target.slice(0, qIdx)) || "/";
  const query = qIdx === -1 ? "?" : req.target.slice(qIdx);

  for (const comp of components) {
    if (comp.item.type !== "string") return { ok: false, reason: "malformed" };
    const name = comp.item.value;
    const id = serializeSfItem(comp);
    if (seen.has(id)) return { ok: false, reason: "duplicate-component" }; // RFC 9421 section 2.5
    seen.add(id);

    let value: string;
    if (name.startsWith("@")) {
      if (!DERIVED.has(name) || comp.params.size > 0) return { ok: false, reason: "unsupported-component" };
      if (name === "@authority") value = req.authority;
      else if (name === "@method") value = req.method.toUpperCase();
      else if (name === "@scheme") value = req.scheme;
      else if (name === "@path") value = path;
      else if (name === "@query") value = query;
      else value = `${req.scheme}://${req.authority}${req.target}`;
    } else {
      // The sender chooses this name, and `Headers.get` throws on anything that is not a field name.
      if (!FIELD_NAME_RE.test(name)) return { ok: false, reason: "unsupported-component" };
      for (const k of comp.params.keys()) if (k !== "key") return { ok: false, reason: "unsupported-component" };
      const raw = req.headers.get(name);
      if (raw === null) return { ok: false, reason: "missing-component" };
      const key = comp.params.get("key");
      if (key) {
        if (key.type !== "string") return { ok: false, reason: "malformed" };
        let dict = dictionaries.get(name);
        if (dict === undefined) {
          dict = parseSfDictionary(raw);
          dictionaries.set(name, dict);
        }
        const member = dict?.get(key.value);
        if (!member) return { ok: false, reason: "missing-component" };
        value = serializeSfMember(member);
      } else {
        value = raw.trim();
      }
    }
    lines.push(`${id}: ${value}`);
  }
  lines.push(`"@signature-params": ${signatureParams}`);
  return { ok: true, base: lines.join("\n") };
}

export interface PublicHost {
  scheme: "http" | "https";
  host: string;
}

/** Accepts `shop.example`, `shop.example:8443` or `http://localhost:3000`. A bare host means https. */
export function parsePublicHosts(hosts: readonly string[] | undefined): PublicHost[] {
  const out: PublicHost[] = [];
  for (const raw of hosts ?? []) {
    const text = raw.trim();
    if (!text || text.includes("*")) continue;
    try {
      const u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      out.push({ scheme: u.protocol === "http:" ? "http" : "https", host: u.host.toLowerCase() });
    } catch {
      // Ignored here; `createObserver` warns about unusable entries.
    }
  }
  return out;
}

export function matchPublicHost(url: URL, hosts: readonly PublicHost[]): PublicHost | null {
  const requested = url.host.toLowerCase();
  // A proxy that terminates TLS may forward `Host: shop.example:443` over plain http.
  const bare = requested.replace(/:(?:443|80)$/, "");
  return hosts.find((h) => h.host === requested || h.host === bare) ?? null;
}

async function verifyEd25519(keys: VerificationKey[], sig: Uint8Array, base: string): Promise<VerificationKey | null> {
  const data = new TextEncoder().encode(base);
  for (const k of keys) {
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: k.x }, { name: "Ed25519" }, false, ["verify"]);
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, sig as BufferSource, data)) return k;
    } catch {
      // An unusable key is the same as no key.
    }
  }
  return null;
}

/**
 * Checks whether a covered component may travel to the backend inside `evidence.proof`.
 * `cookie`, `authorization`, arbitrary `signature-agent` members, and non-binary `content-digest` stay at the edge.
 */
function isSafeProofComponent(
  c: SfItem,
  headers: Headers,
  agents: readonly ParsedSignatureAgent[],
  signers?: readonly SignerEntry[],
): boolean {
  if (c.item.type !== "string") return false;
  const name = c.item.value;
  if (name === "@authority" || name === "@method" || name === "@scheme") return c.params.size === 0;
  if (name === "signature-agent") {
    const key = c.params.get("key");
    if (key) {
      if (key.type !== "string" || c.params.size !== 1) return false;
      const match = agents.find((a) => a.key === key.value);
      return Boolean(match && findSigner(match.url, signers));
    }
    if (c.params.size > 0) return false;
    const raw = headers.get("signature-agent")?.trim() ?? "";
    if (raw.startsWith('"')) return agents.length === 1 && Boolean(findSigner(agents[0]!.url, signers));
    const dict = parseSfDictionary(raw);
    return Boolean(dict && dict.size > 0 && dict.size === agents.length && agents.every((a) => findSigner(a.url, signers)));
  }
  if (name === "content-digest") {
    if (c.params.size > 0) return false;
    const dict = parseSfDictionary(headers.get("content-digest") ?? "");
    return Boolean(dict && dict.size > 0 && [...dict.values()].every((m) => m.kind === "item" && m.item.type === "binary" && m.params.size === 0));
  }
  return false;
}

export interface WebBotAuthOptions {
  method?: string;
  nowMs?: number;
  /** The operator's own hosts. Without them no signature can be `verified`. */
  publicHosts?: readonly string[];
  /** Raw request target (`/a{b}?x=1`). WHATWG `URL` rewrites some octets that signers sign as sent. */
  rawTarget?: string;
  waitUntil?: (p: Promise<unknown>) => void;
  fetchKeyDirectory?: KeyFetcher;
  /** Extra signers the operator has vetted, on top of the bundled allowlist. */
  signers?: readonly SignerEntry[];
  keyStore?: SignerKeyStore;
  /**
   * Wait for a key fetch this request started (5 s at most). Adapters set it because they verify
   * after the response has been sent.
   */
  waitForKeys?: boolean;
}

const clip = (s: string | undefined, max: number) => (s === undefined ? undefined : s.slice(0, max));

/** Verifies a request's Web Bot Auth signature. Never throws. */
export async function checkWebBotAuth(rawUrl: string, headers: Headers, opts: WebBotAuthOptions = {}): Promise<WebBotAuthCheckResult> {
  try {
    return await check(rawUrl, headers, opts);
  } catch (err) {
    // A sender must not be able to drop its own event by breaking the verifier.
    reportInternalError(err);
    return { present: true, evidence: { outcome: "invalid", reason: "verifier-error" } };
  }
}

async function check(rawUrl: string, headers: Headers, opts: WebBotAuthOptions): Promise<WebBotAuthCheckResult> {
  const input = headers.get("signature-input");
  const signature = headers.get("signature");
  const agent = headers.get("signature-agent");
  // Payment schemes and social networks sign requests too. Only this makes a signature one of ours.
  if (!agent && !input?.includes(TAG)) return { present: false };

  const size = (input?.length ?? 0) + (signature?.length ?? 0) + (agent?.length ?? 0);
  const agents = size > MAX_SIGNATURE_HEADER_BYTES ? [] : parseSignatureAgents(agent);
  const fail = (outcome: "invalid" | "unverified", reason: SignatureReason): WebBotAuthCheckResult => ({
    present: true,
    // Naming a signer is a claim even when the rest is unusable.
    evidence: { outcome, reason, ...(agents[0] ? { signer: clip(agents[0].url, 200) } : {}) },
  });
  if (size > MAX_SIGNATURE_HEADER_BYTES) return fail("invalid", "headers-too-large");
  if (!input || !signature || !agent) return fail("invalid", "incomplete-headers");
  if (agents.length === 0) return fail("invalid", "malformed-signature-agent");
  const parsed = parseSignatureInputs(input);
  if (parsed.length === 0) return fail("invalid", "malformed");
  const tagged = parsed.filter((p) => p.tag === TAG);
  if (tagged.length === 0) return fail(parsed.every((p) => p.tag !== undefined) ? "unverified" : "invalid", "missing-tag");

  // A proxy or a second party may add its own signature, so one bad entry must not hide a good one.
  let best: WebBotAuthCheckResult | null = null;
  for (const p of tagged.slice(0, MAX_SIGNATURES)) {
    const res = await checkOne(p, new URL(rawUrl), headers, agents, signature, opts);
    if (res.evidence?.outcome === "verified") return res;
    if (!best || (best.evidence?.outcome === "invalid" && res.evidence?.outcome === "unverified")) best = res;
  }
  return best!;
}

async function checkOne(
  p: ParsedWebBotSignature,
  url: URL,
  headers: Headers,
  agents: ParsedSignatureAgent[],
  signatureHeader: string,
  opts: WebBotAuthOptions,
): Promise<WebBotAuthCheckResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const evidence: SignatureEvidence = { outcome: "invalid", label: clip(p.label, 64) };
  const done = (outcome: SignatureEvidence["outcome"], reason?: SignatureReason, signer?: SignerEntry): WebBotAuthCheckResult => {
    evidence.outcome = outcome;
    if (reason) evidence.reason = reason;
    return { present: true, evidence, ...(signer ? { signer } : {}) };
  };

  // Naming a signer is a claim, whatever becomes of the signature. So it is written down first: an agent
  // whose signature has expired is still an agent, and not a person's browser.
  const agentComps = p.components.filter((c) => c.item.type === "string" && c.item.value === "signature-agent");
  const covered = agentComps.flatMap((c) => {
    const key = c.params.get("key");
    return key ? agents.filter((a) => a.key !== undefined && key.type === "string" && a.key === key.value) : agents;
  });
  // The signer's entry has the name of its signature. Where nobody kept to that, it is the one we can check.
  const agent = covered.find((a) => a.key === p.label) ?? covered.find((a) => findSigner(a.url, opts.signers)) ?? covered[0];
  evidence.signer = clip((agent ?? agents[0]!).url, 200);

  // 1. Required parameters.
  if (p.created === undefined || p.expires === undefined) return done("invalid", "missing-created-or-expires");
  evidence.created = p.created;
  evidence.expires = p.expires;
  if (!p.keyid) return done("invalid", "missing-keyid");
  evidence.keyId = clip(p.keyid, 128);
  if (p.nonce) {
    evidence.nonce =
      p.nonce.length <= 128
        ? p.nonce
        : bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p.nonce))));
  }
  // A signature we cannot check is not a wrong one.
  if (p.alg !== undefined && p.alg !== "ed25519") return done("unverified", "algorithm-mismatch");
  if (p.expires <= p.created || p.expires - p.created > MAX_VALIDITY_WINDOW_SEC) return done("invalid", "invalid-validity-window");
  if (p.created > nowSec + MAX_CLOCK_SKEW_SEC) return done("invalid", "not-yet-valid");
  if (p.expires < nowSec - EXPIRY_GRACE_SEC) return done("invalid", "expired");

  // 2. Required coverage.
  const names = p.components.map((c) => (c.item.type === "string" ? c.item.value : ""));
  if (names.length > MAX_COMPONENTS) return done("invalid", "too-many-components");
  evidence.coveredComponents = names.map((n) => n.slice(0, 64));
  if (!names.includes("@authority") && !names.includes("@target-uri")) return done("invalid", "authority-not-covered");
  if (agentComps.length === 0) return done("invalid", "signature-agent-not-covered");
  if (!agent) return done("invalid", "signature-agent-mismatch");

  const sigBytes = parseSignatureBytes(signatureHeader, p.label);
  if (!sigBytes) return done("invalid", "malformed-signature");
  // Without `alg` the length is all there is to tell, and every other length belongs to another algorithm.
  if (sigBytes.length !== 64) return p.alg ? done("invalid", "malformed-signature") : done("unverified", "algorithm-mismatch");
  evidence.alg = "ed25519";
  evidence.sigHash = bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", sigBytes as BufferSource)));

  // 3. Was it made for this site? Decided from configuration, before any key is fetched.
  const hosts = parsePublicHosts(opts.publicHosts);
  if (hosts.length === 0) return done("unverified", "public-hosts-not-configured");
  const host = matchPublicHost(url, hosts);
  if (!host) return done("unverified", "authority-not-ours");
  evidence.authority = host.host;

  // Joined to the host without anything between them, so a target that does not start with "/" would change the host.
  const target = opts.rawTarget?.startsWith("/") ? opts.rawTarget : `${url.pathname}${url.search}`;
  const built = buildSignatureBase(
    { method: opts.method ?? "GET", scheme: host.scheme, authority: host.host, target, headers },
    p.components,
    p.signatureParams,
  );
  if (!built.ok) return done(built.reason === "unsupported-component" ? "unverified" : "invalid", built.reason);

  // 4. Who signed it?
  const signer = findSigner(agent.url, opts.signers);
  if (!signer) return done("unverified", "signer-not-allowlisted");
  evidence.operator = signer.operator;
  if (signer.platformSigner) evidence.platformSigner = true;

  // 5. Keys, then the cryptographic check.
  const store = opts.keyStore ?? defaultKeyStore;
  let found = store.lookup(signer, p.keyid, nowMs);
  if (found.state !== "found" || found.keyset === "stale") {
    const refreshing = store.refresh(signer, nowMs, opts.fetchKeyDirectory, opts.waitUntil);
    // Also with an old copy of the key in hand: its owner may have withdrawn it since.
    if (refreshing && opts.waitForKeys) {
      await refreshing;
      found = store.lookup(signer, p.keyid, nowMs);
    }
  }
  if (found.state !== "found") {
    if (p.components.every((c) => isSafeProofComponent(c, headers, agents, opts.signers))) {
      evidence.proof = { base: built.base, signature: bytesToBase64(sigBytes) };
    }
    return done("unverified", found.state === "unavailable" ? "directory-unavailable" : "key-not-found", signer);
  }
  evidence.keyset = found.keyset;
  evidence.keysetFetchedAt = Math.floor(found.fetchedAtMs / 1000);

  const key = await verifyEd25519(found.keys, sigBytes, built.base);
  if (!key) return done("invalid", "signature-mismatch", signer);
  evidence.keyThumbprint = key.thumbprint;
  return done("verified", undefined, signer);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}
