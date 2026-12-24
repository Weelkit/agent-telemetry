/** IPv4 and IPv6 parsing, range matching and dated vendor address lists. Makes no network calls: see `address-lists.ts`. */

export interface ParsedCidr {
  version: 4 | 6;
  network: bigint;
  mask: bigint;
  start: bigint;
  end: bigint;
}

export interface CompiledIpRanges {
  v4: Array<[bigint, bigint]>;
  v6: Array<[bigint, bigint]>;
}

const IPV4_BITS = 32n;
const IPV6_BITS = 128n;
const IPV4_ALL = (1n << IPV4_BITS) - 1n;
const IPV6_ALL = (1n << IPV6_BITS) - 1n;

/** Parses an IPv4 address into a 32-bit BigInt, or null if invalid. */
export function parseIpv4(raw: string): bigint | null {
  const parts = raw.trim().split(".");
  if (parts.length !== 4) return null;
  let val = 0n;
  for (const p of parts) {
    // No leading zeros: some systems read them as octal, so the same text could mean two addresses.
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    val = (val << 8n) | BigInt(n);
  }
  return val;
}

/** Parses an IPv6 address (supporting :: shorthand and ::ffff:a.b.c.d) into a 128-bit BigInt, or null. */
export function parseIpv6(raw: string): bigint | null {
  let s = raw.trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zoneIdx = s.indexOf("%");
  if (zoneIdx !== -1) s = s.slice(0, zoneIdx);
  if (!s) return null;

  const lastColon = s.lastIndexOf(":");
  if (lastColon !== -1 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleParts = s.split("::");
  if (doubleParts.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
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
    const zeros = new Array<number>(8 - left.length - right.length).fill(0);
    groups = [...left, ...zeros, ...right];
  } else {
    const all = parseGroups(s);
    if (!all || all.length !== 8) return null;
    groups = all;
  }

  let val = 0n;
  for (const g of groups) {
    val = (val << 16n) | BigInt(g);
  }
  return val;
}

/** Prefixes of IPv6 addresses that carry an IPv4 address: `::ffff:a.b.c.d`, and `64:ff9b::a.b.c.d` from a NAT64 gateway. */
const CARRIES_IPV4 = [0xffffn, 0x64ff9b_0000_0000_0000_0000n];

/** Normalizes an IP string into `{ version, value }`. An IPv4 address inside an IPv6 one is unwrapped. */
export function parseIp(raw: string): { version: 4 | 6; value: bigint } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes(":")) {
    const v4 = parseIpv4(trimmed);
    return v4 === null ? null : { version: 4, value: v4 };
  }
  const v6 = parseIpv6(trimmed);
  if (v6 === null) return null;
  if (CARRIES_IPV4.includes(v6 >> 32n)) {
    return { version: 4, value: v6 & IPV4_ALL };
  }
  return { version: 6, value: v6 };
}

/**
 * Cleans an address as proxies write it: `1.2.3.4:51234`, `[2001:db8::1]:443`, `::ffff:1.2.3.4` and
 * `fe80::1%en0` all lose their decoration. Returns undefined for anything that is not an address.
 */
export function normalizeClientIp(raw: string | null | undefined): string | undefined {
  let s = raw?.trim().replace(/^"|"$/g, "") ?? "";
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
  if (bracketed) s = bracketed[1]!;
  else if (/^[\d.]+:\d{1,5}$/.test(s)) s = s.slice(0, s.indexOf(":"));
  s = s.replace(/%.*$/, "").toLowerCase();
  const ip = parseIp(s);
  if (!ip) return undefined;
  return ip.version === 4 ? formatIpv4(ip.value) : s;
}

const NON_PUBLIC = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.168.0.0/16", "224.0.0.0/3", "::/127", "fc00::/7", "fe80::/10", "ff00::/8",
];
let nonPublic: CompiledIpRanges | undefined;

/** False for private, loopback, link-local, carrier-shared and multicast addresses. */
export function isPublicIp(rawIp: string): boolean {
  const ip = parseIp(rawIp);
  if (!ip) return false;
  nonPublic ??= compileCidrs(NON_PUBLIC);
  return !binarySearchIntervals(ip.version === 4 ? nonPublic.v4 : nonPublic.v6, ip.value);
}

/** Formats an IPv4 or IPv6 BigInt back into canonical text. */
function formatIpv4(v: bigint): string {
  return [
    Number((v >> 24n) & 0xffn),
    Number((v >> 16n) & 0xffn),
    Number((v >> 8n) & 0xffn),
    Number(v & 0xffn),
  ].join(".");
}

/** Masks an IP address to a /24 (IPv4) or /48 (IPv6) prefix for privacy-safe browser telemetry. */
export function maskIpPrefix(rawIp: string): string | undefined {
  const parsed = parseIp(rawIp);
  if (!parsed) return undefined;
  if (parsed.version === 4) {
    const net = parsed.value & 0xffffff00n;
    return `${formatIpv4(net)}/24`;
  }
  const g1 = Number((parsed.value >> 112n) & 0xffffn).toString(16);
  const g2 = Number((parsed.value >> 96n) & 0xffffn).toString(16);
  const g3 = Number((parsed.value >> 80n) & 0xffffn).toString(16);
  return `${g1}:${g2}:${g3}::/48`;
}

/** Parses an IPv4 or IPv6 CIDR string into `{ version, network, mask, start, end }`. */
export function parseCidr(raw: string): ParsedCidr | null {
  const m = /^([^/]+)(?:\/(0|[1-9]\d{0,2}))?$/.exec(raw.trim()); // "1.2.3.4/" must not become /0
  const ip = m && parseIp(m[1]!);
  if (!ip) return null;
  const maxBits = ip.version === 4 ? 32 : 128;
  const prefix = m[2] === undefined ? maxBits : Number(m[2]);
  if (prefix > maxBits) return null;
  const totalBits = ip.version === 4 ? IPV4_BITS : IPV6_BITS;
  const allOnes = ip.version === 4 ? IPV4_ALL : IPV6_ALL;
  const mask = prefix === 0 ? 0n : (allOnes << (totalBits - BigInt(prefix))) & allOnes;
  const network = ip.value & mask;
  const hostMask = allOnes ^ mask;
  return {
    version: ip.version,
    network,
    mask,
    start: network,
    end: network | hostMask,
  };
}

/** Returns true when `rawIp` falls inside any CIDR in `cidrs`. */
export function isIpInCidrs(rawIp: string, cidrs: readonly ParsedCidr[]): boolean {
  const ip = parseIp(rawIp);
  if (!ip) return false;
  for (const cidr of cidrs) {
    if (cidr.version === ip.version && (ip.value & cidr.mask) === cidr.network) {
      return true;
    }
  }
  return false;
}

function mergeIntervals(intervals: Array<[bigint, bigint]>): Array<[bigint, bigint]> {
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const merged: Array<[bigint, bigint]> = [intervals[0]!];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1] + 1n) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

function binarySearchIntervals(intervals: ReadonlyArray<[bigint, bigint]>, value: bigint): boolean {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = intervals[mid]!;
    if (value < start) {
      hi = mid - 1;
    } else if (value > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/** Compiles a list of CIDR strings into sorted, merged IPv4 and IPv6 intervals for O(log N) binary search. */
export function compileCidrs(cidrs: readonly string[]): CompiledIpRanges {
  const v4: Array<[bigint, bigint]> = [];
  const v6: Array<[bigint, bigint]> = [];
  for (const raw of cidrs) {
    const parsed = parseCidr(raw);
    if (!parsed) continue;
    if (parsed.version === 4) v4.push([parsed.start, parsed.end]);
    else v6.push([parsed.start, parsed.end]);
  }
  return {
    v4: mergeIntervals(v4),
    v6: mergeIntervals(v6),
  };
}

export type SnapshotMatchOutcome = "matched" | "not_matched" | "no_v6_coverage" | "no_feed";

export interface IpFeedSnapshot {
  /** When this list was last fetched from the vendor. */
  fetchedAt: string;
  cidrs: string[];
}

export interface IpSnapshotData {
  generatedAt: string;
  feeds: Record<string, IpFeedSnapshot>;
}

interface FeedSlot {
  cidrs: readonly string[];
  /** Undefined for a list the operator supplied: its freshness is their decision. */
  fetchedAtMs?: number;
  ranges?: CompiledIpRanges;
}

/**
 * Matches addresses against dated snapshots of vendor lists. Makes no network calls. Each list is
 * compiled the first time it is needed and then kept, so a cold start pays only for what it uses.
 */
export class IpSnapshotMatcher {
  readonly generatedAt: string;
  private readonly feeds = new Map<string, FeedSlot>();

  constructor(snapshot: IpSnapshotData) {
    this.generatedAt = snapshot.generatedAt;
    for (const [id, feed] of Object.entries(snapshot.feeds)) {
      const at = Date.parse(feed.fetchedAt);
      this.feeds.set(id, { cidrs: feed.cidrs, fetchedAtMs: Number.isFinite(at) ? at : 0 });
    }
  }

  /** The same with some lists of the operator's own. The others stay shared, so a renewed one is new here as well. */
  with(custom: Record<string, readonly string[]>): IpSnapshotMatcher {
    const copy = new IpSnapshotMatcher({ generatedAt: this.generatedAt, feeds: {} });
    for (const [id, slot] of this.feeds) copy.feeds.set(id, slot);
    for (const [id, cidrs] of Object.entries(custom)) copy.feeds.set(id.toLowerCase(), { cidrs });
    return copy;
  }

  /** Puts a newer copy of a list in place, for everyone who shares it. */
  renew(feedId: string, cidrs: readonly string[], fetchedAtMs: number): void {
    const slot = this.feeds.get(feedId);
    if (slot) Object.assign(slot, { cidrs, fetchedAtMs, ranges: undefined });
  }

  cidrs(feedId: string): readonly string[] | undefined {
    return this.feeds.get(feedId)?.cidrs;
  }

  /** `no_v6_coverage` keeps a genuine IPv6 crawler from looking like a spoof when the vendor lists only IPv4. */
  match(rawIp: string, feedId: string): SnapshotMatchOutcome {
    const ip = parseIp(rawIp);
    const slot = this.feeds.get(feedId);
    if (!ip || !slot) return "no_feed";
    const ranges = (slot.ranges ??= compileCidrs(slot.cidrs));
    const own = ip.version === 4 ? ranges.v4 : ranges.v6;
    if (own.length === 0) return ip.version === 6 && ranges.v4.length > 0 ? "no_v6_coverage" : "no_feed";
    return binarySearchIntervals(own, ip.value) ? "matched" : "not_matched";
  }

  /** Age of one list, or undefined when the operator supplied it. */
  ageSec(feedId: string, nowMs: number): number | undefined {
    const at = this.feeds.get(feedId)?.fetchedAtMs;
    return at === undefined ? undefined : Math.max(0, Math.floor((nowMs - at) / 1000));
  }
}
