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

const V4 = /^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?$/;
const V6 = /^[0-9a-f:]+(?:\/\d{1,3})?$/i;

/** Reads the subset of TOML that Anthropic's SAIL file uses. */
export function parseSail(text: string): { prefix_sets: SailTable[]; services: SailTable[] } {
  const tables = new Map<string, SailTable[]>();
  let current: SailTable = {};
  const source = text.replace(/^[ \t]*#.*$/gm, "");
  const re = /\[\[[ \t]*([\w-]+)[ \t]*\]\]|^[ \t]*([\w-]+)[ \t]*=[ \t]*(\[[^\]]*\]|"[^"\n]*"|[^\s#]+)/gm;
  for (const [, table, key, value] of source.matchAll(re)) {
    if (table) {
      current = {};
      tables.set(table, [...(tables.get(table) ?? []), current]);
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

/** Nobody on the internet sends from these. With one of them on a list, a visitor inside a company network could pass as a bot. */
const NOT_PUBLIC = ([["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const).map(
  ([ip, bits]) => blockOf(ip, bits),
);
/** Four times what the largest list covers today. */
const MAX_V4_ADDRESSES = 2 ** 18;

function blockOf(ip: string, bits: number) {
  const start = ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
  const size = 2 ** (32 - bits);
  return { from: start - (start % size), to: start - (start % size) + size - 1, size };
}
const v4BlockOf = (cidr: string) => blockOf(cidr.split("/")[0]!, Number(cidr.split("/")[1] ?? 32));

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
  const bad = cidrs.filter((c) => !V4.test(c) && !(c.includes(":") && V6.test(c)));
  if (bad.length > 0) issues.push(`not an address: ${bad[0]}`);
  const wide = cidrs.filter((c) => c.includes("/") && Number(c.split("/")[1]) < (c.includes(":") ? 24 : 12));
  if (wide.length > 0) issues.push(`suspiciously wide range: ${wide[0]}`);
  const v4 = cidrs.filter((c) => V4.test(c));
  const inside = v4.find((c) => NOT_PUBLIC.some((n) => v4BlockOf(c).from <= n.to && v4BlockOf(c).to >= n.from)) ?? cidrs.find((c) => /^(?:f[cdef]|::(?:1)?(?:\/|$))/i.test(c));
  if (inside) issues.push(`not a public range: ${inside}`);
  // Many small ranges can cover the whole internet just as well as one wide one.
  const covered = v4.reduce((n, c) => n + v4BlockOf(c).size, 0);
  if (covered > MAX_V4_ADDRESSES) issues.push(`covers ${covered} addresses, which is more than any list we know`);
  if (exhaustive !== undefined && exhaustive !== (feed.completeness === "stated")) {
    issues.push(`the vendor says exhaustive=${exhaustive} but the registry says ${feed.completeness}`);
  }
  if (!allowShrink && oldCidrs && cidrs.length < oldCidrs.length * 0.7) {
    issues.push(`shrank from ${oldCidrs.length} to ${cidrs.length}; rerun with --allow-shrink after checking`);
  }
  return issues;
}
