/**
 * Reads the address lists that vendors publish, and says what is wrong with one. Used by `npm run registry:update`
 * and, when a copy is out of date, by the running SDK. That script imports this file as it is, so no imports here.
 */

/** What the registry says about a list. */
export interface FeedFormat {
  /** Default: JSON with `prefixes`, as Google publishes it. */
  format?: "text";
  /** The name of the service in a SAIL file. */
  sailService?: string;
}

export interface VendorList {
  cidrs: string[];
  /** Does the vendor call the list complete? Undefined when the format cannot say it. */
  exhaustive?: boolean;
}

type SailTable = Record<string, string | string[]>;

/** Strips TOML `#` comments outside double-quoted strings. */
function stripSailComments(text: string): string {
  let out = "";
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuote) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuote = false;
      }
    } else if (ch === '"') {
      inQuote = true;
      out += ch;
    } else if (ch === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Reads the subset of TOML that Anthropic's SAIL file uses. */
export function parseSail(text: string): { prefix_sets: SailTable[]; services: SailTable[] } {
  const tables = new Map<string, SailTable[]>();
  let current: SailTable = {};
  const source = stripSailComments(text);
  const re = /\[\[[ \t]*([\w-]+)[ \t]*\]\]|^[ \t]*\[(?![\[])[ \t]*([\w.-]+)[ \t]*\]|^[ \t]*([\w-]+)[ \t]*=[ \t]*(\[[^\]]*\]|"[^"\n]*"|[^\s]+)/gm;
  for (const [, arrayTable, singleTable, key, value] of source.matchAll(re)) {
    if (arrayTable) {
      current = {};
      tables.set(arrayTable, [...(tables.get(arrayTable) ?? []), current]);
    } else if (singleTable) {
      current = {};
    } else {
      current[key!] = value!.startsWith("[") ? [...value!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!) : value!.startsWith('"') ? value!.slice(1, -1) : value!;
    }
  }
  return { prefix_sets: tables.get("prefix_sets") ?? [], services: tables.get("services") ?? [] };
}

/** Returns the list and, when the vendor states it, whether the vendor calls the list complete. */
export function extractPrefixes(text: string, feed: FeedFormat): VendorList {
  let raw: string[] = [];
  let exhaustive: boolean | undefined;
  if (feed.sailService) {
    const sail = parseSail(text);
    const service = sail.services.find((s) => s.name === feed.sailService);
    if (!service) throw new Error(`SAIL file has no service ${feed.sailService}`);
    exhaustive = service.exhaustive === "true";
    for (const name of service.prefix_sets ?? []) {
      const set = sail.prefix_sets.find((s) => s.name === name);
      if (!set) throw new Error(`SAIL file has no prefix set ${name}`);
      raw.push(...(set.ipv4_prefixes ?? []), ...(set.ipv6_prefixes ?? []));
    }
  } else if (feed.format === "text") {
    raw = text.split("\n").map((line) => line.replace(/#.*/, "").trim()).filter(Boolean);
  } else {
    const { prefixes } = JSON.parse(text) as { prefixes?: Array<string | { ipv4Prefix?: unknown; ipv6Prefix?: unknown } | null> };
    if (!Array.isArray(prefixes)) throw new Error("no prefixes array");
    raw = prefixes.flatMap((p) => (typeof p === "string" ? [p] : [p?.ipv4Prefix, p?.ipv6Prefix])).filter((p): p is string => typeof p === "string");
  }
  return { cidrs: [...new Set(raw.map((p) => p.trim().replace(/\/32$/, "")))].sort(), exhaustive };
}

const IPV4_BITS = 32n;
const IPV6_BITS = 128n;
const IPV4_ALL = (1n << IPV4_BITS) - 1n;
const IPV6_ALL = (1n << IPV6_BITS) - 1n;
/** Four times what the largest list covers today. */
const MAX_V4_ADDRESSES = 2n ** 18n;

interface ParsedFeedCidr {
  raw: string;
  version: 4 | 6;
  prefix: number;
  start: bigint;
  end: bigint;
}

function parseV4(raw: string): bigint | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  let val = 0n;
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    val = (val << 8n) | BigInt(n);
  }
  return val;
}

function parseV6(raw: string): bigint | null {
  let s = raw.toLowerCase();
  if (!s || s.includes("[") || s.includes("]") || s.includes("%")) return null;
  const lastColon = s.lastIndexOf(":");
  if (lastColon !== -1 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseV4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleParts = s.split("::");
  if (doubleParts.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  let groups: number[];
  if (doubleParts.length === 2) {
    const left = parseGroups(doubleParts[0]!);
    const right = parseGroups(doubleParts[1]!);
    if (!left || !right || left.length + right.length > 8) return null;
    groups = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  } else {
    const all = parseGroups(s);
    if (!all || all.length !== 8) return null;
    groups = all;
  }
  let val = 0n;
  for (const g of groups) val = (val << 16n) | BigInt(g);
  return val;
}

function parseFeedCidr(raw: string): ParsedFeedCidr | null {
  const m = /^([^/]+)(?:\/(0|[1-9]\d{0,2}))?$/.exec(raw.trim());
  if (!m) return null;
  const addr = m[1]!;
  const version: 4 | 6 = addr.includes(":") ? 6 : 4;
  const val = version === 4 ? parseV4(addr) : parseV6(addr);
  if (val === null) return null;
  const maxBits = version === 4 ? 32 : 128;
  const prefix = m[2] === undefined ? maxBits : Number(m[2]);
  if (prefix > maxBits) return null;
  const totalBits = version === 4 ? IPV4_BITS : IPV6_BITS;
  const allOnes = version === 4 ? IPV4_ALL : IPV6_ALL;
  const mask = prefix === 0 ? 0n : (allOnes << (totalBits - BigInt(prefix))) & allOnes;
  const start = val & mask;
  const end = start | (allOnes ^ mask);
  return { raw, version, prefix, start, end };
}

/** Nobody on the internet sends from these. With one of them on a list, a visitor inside a company network could pass as a bot. */
const NON_PUBLIC_V4 = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3"].map(
  (c) => parseFeedCidr(c)!,
);
const NON_PUBLIC_V6 = ["::/127", "fc00::/7", "fe80::/10", "ff00::/8", "::ffff:0:0/96", "64:ff9b::/96"].map((c) => parseFeedCidr(c)!);

function overlaps(a: ParsedFeedCidr, b: ParsedFeedCidr): boolean {
  return a.version === b.version && a.start <= b.end && a.end >= b.start;
}

/** Returns the reasons not to use a new copy of a list. */
export function reviewFeed({
  feed,
  cidrs,
  exhaustive,
  oldCidrs,
  allowShrink = false,
}: VendorList & { feed: { completeness: string }; oldCidrs?: readonly string[]; allowShrink?: boolean }): string[] {
  const issues: string[] = [];
  if (cidrs.length === 0) issues.push("the list is empty");
  const parsed: ParsedFeedCidr[] = [];
  let bad: string | undefined;
  for (const c of cidrs) {
    const p = parseFeedCidr(c);
    if (!p) bad ??= c;
    else parsed.push(p);
  }
  if (bad !== undefined) issues.push(`not an address: ${bad}`);
  const wide = parsed.find((p) => p.prefix < (p.version === 6 ? 24 : 12));
  if (wide) issues.push(`suspiciously wide range: ${wide.raw}`);
  const inside = parsed.find((p) => (p.version === 4 ? NON_PUBLIC_V4 : NON_PUBLIC_V6).some((n) => overlaps(p, n)));
  if (inside) issues.push(`not a public range: ${inside.raw}`);
  // Many small ranges can cover the whole internet just as well as one wide one.
  const covered = parsed.reduce((n, p) => (p.version === 4 ? n + (p.end - p.start + 1n) : n), 0n);
  if (covered > MAX_V4_ADDRESSES) issues.push(`covers ${covered} addresses, which is more than any list we know`);
  if (exhaustive !== undefined && exhaustive !== (feed.completeness === "stated")) {
    issues.push(`the vendor says exhaustive=${exhaustive} but the registry says ${feed.completeness}`);
  }
  if (!allowShrink && oldCidrs && cidrs.length < oldCidrs.length * 0.7) {
    issues.push(`shrank from ${oldCidrs.length} to ${cidrs.length}; rerun with --allow-shrink after checking`);
  }
  return issues;
}
