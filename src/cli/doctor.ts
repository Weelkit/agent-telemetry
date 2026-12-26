/** `doctor`: visits a site that uses the SDK, checks each part from outside, and says how to repair it. */

import { parseArgs } from "node:util";
import { BEACON_SCRIPT } from "../client/script";
import { createSnapshotMatcher, DEFAULT_IP_SNAPSHOT, FEEDS, REGISTRY_VERSION } from "../registry";
import { sdkInfo } from "../classify";
import { weelkitSink } from "../sinks/http";
import { cleanPrefix } from "../observer";
import { generateUuidV7, isStrongSecret, MIN_SECRET_BYTES, tokenAddressCheck } from "../token";
import { isLocalHost } from "../options";
import { SDK_VERSION } from "../version";
import type { RequestEvent } from "../types";
import { bold, clean, dim, green, out, parseUrl, red, UsageError, yellow } from "./output";

export const DOCTOR_HELP = `agent-telemetry doctor <url> [options]

Visits a page of your site as a program would, and checks every part of the setup.

  --prefix <path>   Your beaconPrefix, if you changed it. Default /_a.
  --send-test       Also send one test event to WEELKIT_ENDPOINT, marked as development.
  --json            Print JSON.

Set WEELKIT_SITE_SECRET in the environment to also check which client address your server sees.
Exits with 1 when something is broken.`;

type Status = "ok" | "warn" | "fail" | "skip";
export interface Check {
  name: string;
  status: Status;
  found: string;
  fix?: string;
}

const USER_AGENT = `agent-telemetry-doctor/${SDK_VERSION}`;
/** Reserved for documentation, so no visitor can have it. */
const FORGED = "203.0.113.77";
const TOKEN = /\bwk;desc="?(wk2\.[A-Za-z0-9_-]+)/;

function* privateAddresses(): Generator<string> {
  // Probe loopback first (fast path for local proxies, and matches test expectations).
  yield "127.0.0.1";
  yield "::1";
  yield "127.0.0.2";
  yield "127.0.1.1";
  yield "0.0.0.0";
  yield "::";
  // Link-local (cloud metadata, APIPA, IPv6).
  for (const ip of ["169.254.0.1", "169.254.1.1", "169.254.169.254", "169.254.169.253", "fe80::1", "fe80::2"]) yield ip;
  // IPv6 ULA (fc00::/7: Docker, Fly.io fdaa::, Tailscale fd7a::, common fd00::).
  for (const ip of ["fc00::1", "fd00::1", "fd00::2", "fdaa::1", "fd7a:115c:a1e0::1"]) yield ip;
  // Representative RFC 1918 container, gateway and proxy addresses.
  for (const c of [0, 1, 2, 10, 65, 100]) for (let d = 1; d < 255; d++) yield `192.168.${c}.${d}`;
  for (let b = 16; b <= 31; b++) for (const c of [0, 1]) for (let d = 1; d <= 20; d++) yield `172.${b}.${c}.${d}`;
  for (const b of [0, 1, 2, 10, 244]) for (const c of [0, 1]) for (let d = 1; d <= 20; d++) yield `10.${b}.${c}.${d}`;
  // Representative CGNAT (100.64.0.0/10) addresses.
  for (let b = 64; b <= 127; b++) for (const d of [1, 2, 3, 10]) yield `100.${b}.0.${d}`;
  for (let d = 1; d < 255; d++) yield `100.64.0.${d}`;
}

const errReason = (err: unknown): string =>
  err instanceof Error ? ((err.cause as { code?: string } | undefined)?.code ?? err.name) : "error";

const tryUrl = (src: string, base: URL): URL | null => {
  try {
    return new URL(src, base);
  } catch {
    return null;
  }
};

export async function examine(page: URL, opts: { prefix?: string; secret?: string; fetcher?: typeof fetch } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, status: Status, found: string, fix?: string) => checks.push({ name, status, found, ...(fix && status !== "ok" ? { fix } : {}) });
  const fetcher = opts.fetcher ?? fetch;
  const prefix = cleanPrefix(opts.prefix);
  const ask = (url: URL, init: RequestInit = {}) =>
    fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(15_000), ...init, headers: { "user-agent": USER_AGENT, accept: "text/html", ...init.headers } });
  /** As a browser does it when a site adds a slash to every address. After 307 and 308 it repeats a POST as it was. */
  const askAsBrowser = async (to: URL, init: RequestInit) => {
    const first = await ask(to, init);
    const location = first.headers.get("location");
    const next = (first.status === 307 || first.status === 308) && location ? tryUrl(location, to) : null;
    if (next?.origin !== to.origin) return first;
    void first.body?.cancel();
    return ask(next, init);
  };

  // ── The page ──
  let url = page;
  let res: Response;
  try {
    res = await ask(url);
    for (let hops = 0; hops < 5 && res.status >= 300 && res.status < 400 && res.headers.has("location"); hops++) {
      const next = new URL(res.headers.get("location")!, url);
      if (next.protocol !== "http:" && next.protocol !== "https:") break;
      void res.body?.cancel();
      url = next;
      res = await ask(url);
    }
  } catch (err) {
    add("page", "fail", `no answer from ${url.host} (${err instanceof Error ? ((err.cause as { code?: string } | undefined)?.code ?? err.name) : "error"})`, "Is the server running, and the address right?");
    return checks;
  }
  const html = (await res.text()).slice(0, 5_000_000);
  const type = res.headers.get("content-type") ?? "no content type";
  if (!res.ok || !/html/i.test(type)) {
    add("page", "fail", `${url.href} answered ${res.status}, ${type}`, res.status === 403 || res.status === 429 ? "A firewall may refuse programs. Allow this check, or run it from an allowed address." : "Give the address of an ordinary HTML page.");
    return checks;
  }
  add("page", "ok", `${url.href} answered ${res.status}, ${type}`);

  // ── The visit token ──
  const token = TOKEN.exec(res.headers.get("server-timing") ?? "")?.[1];
  if (!token) {
    add("visit token", "warn", "the page has no visit token, so page views cannot be tied to requests", "Set WEELKIT_SITE_SECRET (openssl rand -hex 32). If it is set, something in front of your server removes the Server-Timing header.");
  } else {
    try {
      const again = await ask(url).then((r) => (void r.body?.cancel(), r));
      const second = TOKEN.exec(again.headers.get("server-timing") ?? "")?.[1];
      if (second === token) add("visit token", "warn", "two visits got the same token, so a cache serves this page", "That works, but requests answered by the cache are not seen by the server. Run the SDK in front of the cache to count them.");
      else add("visit token", "ok", "every visit gets its own");
    } catch (err) {
      add("visit token", "fail", `second visit failed (${errReason(err)})`, "Check why the server failed on a second request.");
    }
  }

  // ── The browser script ──
  // The page knows its address best: a base path may stand in front of the prefix.
  const tag = [...html.matchAll(/<script[^>]*?\ssrc\s*=\s*["']?([^"'\s>]+)/gi)]
    .map(([, src]) => tryUrl(src!.replace(/&amp;/g, "&"), url))
    .find((u): u is URL => u !== null && u.origin === url.origin && u.pathname.endsWith(`${prefix}/b.js`));
  const scriptUrl = tag ?? new URL(`${prefix}/b.js`, url);
  const endpoint = new URL("e", scriptUrl);
  try {
    const script = await askAsBrowser(scriptUrl, { headers: { accept: "*/*" } });
    const code = await script.text();
    if (!script.ok || !/javascript/i.test(script.headers.get("content-type") ?? "")) {
      add("browser script", "fail", `${scriptUrl.pathname} answered ${script.status}, ${script.headers.get("content-type") ?? "no content type"}`, `Let ${prefix}/* reach the middleware: check the matcher (Next.js), run_worker_first (Workers) and your rewrites.`);
    } else if (code !== BEACON_SCRIPT) {
      add("browser script", "warn", `${scriptUrl.pathname} is not the one of version ${SDK_VERSION}`, "Deploy the current version. Browsers keep the old script for a day.");
    } else add("browser script", "ok", `${scriptUrl.pathname} is served, version ${SDK_VERSION}`);
  } catch (err) {
    add("browser script", "fail", `${scriptUrl.pathname} could not be fetched (${errReason(err)})`, `Let ${prefix}/* reach the middleware.`);
  }

  if (tag) add("script tag", "ok", "the page loads the script");
  else add("script tag", "warn", "this page does not load the script", `Add <script defer src="${prefix}/b.js"></script> to every page. Ignore this if you import the client module in your bundle.`);

  // ── Its endpoint. The body is not a page event, so nothing is recorded. ──
  try {
    const post = await askAsBrowser(endpoint, { method: "POST", body: "{}", headers: { "content-type": "application/json", origin: url.origin, "sec-fetch-site": "same-origin" } });
    void post.body?.cancel();
    if (post.status === 204) add("page events", "ok", `${endpoint.pathname} accepts them`);
    else add("page events", "fail", `${endpoint.pathname} answered ${post.status} to a POST`, post.status === 403 ? "A CSRF check or firewall refuses the POST. Let the SDK run before it." : `Let POST ${endpoint.pathname} reach the middleware.`);
  } catch (err) {
    add("page events", "fail", `${endpoint.pathname} could not be reached (${errReason(err)})`, `Let POST ${endpoint.pathname} reach the middleware.`);
  }

  // ── The client address ──
  const { secret } = opts;
  if (!token) {
    add("client address", "skip", "needs a visit token");
  } else if (!secret) {
    add("client address", "skip", "set WEELKIT_SITE_SECRET here to check it");
  } else if (!isStrongSecret(secret)) {
    add("client address", "warn", `WEELKIT_SITE_SECRET is shorter than ${MIN_SECRET_BYTES} bytes, so it is ignored`, "Create a secret with: openssl rand -hex 32");
  } else {
    try {
      const forged = await ask(url, { headers: { "x-forwarded-for": FORGED, "x-real-ip": FORGED, "x-vercel-forwarded-for": FORGED, "cf-connecting-ip": FORGED, "true-client-ip": FORGED } });
      void forged.body?.cancel();
      const forgedToken = TOKEN.exec(forged.headers.get("server-timing") ?? "")?.[1];
      const sees = await tokenAddressCheck(secret, token, url.host, USER_AGENT);
      const seesForged = forgedToken ? await tokenAddressCheck(secret, forgedToken, url.host, USER_AGENT) : null;
      if (!sees) add("client address", "warn", "the token was not made with this secret for this host", "Use the secret of the server. If a proxy changes the Host header, pass the original on.");
      else if (sees("")) add("client address", "fail", "the server does not know the visitor's address", "Make sure your runtime or adapter passes the visitor's IP address, or check trustProxy.");
      else if (seesForged?.(FORGED)) add("client address", "fail", "the server believes an address that this program made up", "Lower trustProxy, or make sure that the server can only be reached through your proxy. Until then anybody can pretend to be Googlebot.");
      else if (isLocalHost(url.host)) add("client address", "ok", "forged addresses are ignored");
      else {
        let found: string | undefined;
        for (const ip of privateAddresses()) if (sees(ip)) { found = ip; break; }
        if (found) add("client address", "fail", `the server sees ${found} instead of the visitor`, "A proxy stands in between. Set trustProxy to the number of proxies in front of the server.");
        else add("client address", "ok", "it is public, and forged ones are ignored");
      }
    } catch (err) {
      add("client address", "fail", `forged-header check failed (${errReason(err)})`, "Check why the server failed when forwarding headers were sent.");
    }
  }
  return checks;
}

async function sendTest(): Promise<Check> {
  const { WEELKIT_ENDPOINT: endpoint, WEELKIT_INGEST_KEY: ingestKey } = process.env;
  if (!endpoint || !ingestKey) return { name: "delivery", status: "fail", found: "WEELKIT_ENDPOINT or WEELKIT_INGEST_KEY is not set here", fix: "Set both in the environment of this command." };
  const event: RequestEvent = {
    v: 3, kind: "request", eventId: generateUuidV7(), ts: new Date().toISOString(), site: "doctor.invalid", env: "development", sdk: sdkInfo(createSnapshotMatcher()),
    request: { method: "GET", path: "/agent-telemetry-doctor", surface: "html", outcome: "page", status: 200, purpose: "none" },
    tokenId: null, client: { kind: "http_client", evidence: [], ua: USER_AGENT }, identity: null, signature: null, referral: null, platform: null, net: {}, hint: "automation",
  };
  try {
    await weelkitSink({ endpoint, ingestKey }).send([event]);
    return { name: "delivery", status: "ok", found: "the endpoint accepted a test event" };
  } catch (err) {
    return { name: "delivery", status: "fail", found: err instanceof Error ? err.message : "failed", fix: "Compare WEELKIT_ENDPOINT and WEELKIT_INGEST_KEY with your dashboard." };
  }
}

/** What the bundled lists can still do. Each complete list has its own time limit for exposing a fake. */
export function checkLists(nowMs = Date.now()): Check {
  const days = Math.floor((nowMs - Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt)) / 86_400_000);
  const complete = [...FEEDS].filter(([, feed]) => feed.completeness === "stated");
  const isFresh = ([id, feed]: (typeof complete)[number]) => nowMs - Date.parse(DEFAULT_IP_SNAPSHOT.feeds[id]!.fetchedAt) <= (feed.mismatchMaxAgeHours ?? 0) * 3_600_000;
  const names = (feeds: typeof complete) => feeds.map(([id]) => id).join(", ") || "none";
  const expired = complete.filter((f) => !isFresh(f));
  // One operator gives its list an hour. No package can be that fresh, so that is not worth a warning.
  const isLate = days > 90 || expired.some(([, feed]) => (feed.mismatchMaxAgeHours ?? 0) >= 24);
  return {
    name: "crawler lists",
    status: isLate ? "warn" : "ok",
    found:
      `the bundled lists are ${days} day(s) old, registry ${REGISTRY_VERSION}. All ${FEEDS.size} can confirm a genuine bot. ` +
      `Fresh enough to expose a fake: ${names(complete.filter(isFresh))}. Too old for that: ${names(expired)}`,
    ...(isLate ? { fix: "Update the package, or pass current ranges in customIpRanges. Until then your server fetches a list again when it needs it, if it can reach the operator." } : {}),
  };
}

export async function doctor(args: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { prefix: { type: "string" }, "send-test": { type: "boolean", default: false }, json: { type: "boolean", default: false } },
  });
  if (positionals.length > 1) throw new UsageError(`One address at a time. Not understood: ${clean(positionals[1]!)}`);
  const checks = await examine(parseUrl(positionals[0]), { prefix: v.prefix, secret: process.env.WEELKIT_SITE_SECRET });
  if (v["send-test"]) checks.push(await sendTest());

  checks.push(checkLists());
  const failed = checks.some((c) => c.status === "fail");
  if (v.json) return out(JSON.stringify({ ok: !failed, checks }, null, 2)), failed ? 1 : 0;
  const mark = { ok: green("✓"), warn: yellow("!"), fail: red("✗"), skip: dim("-") };
  for (const c of checks) {
    out(`${mark[c.status]} ${bold(c.name.padEnd(15))} ${clean(c.found)}`);
    if (c.fix) out(`  ${" ".repeat(15)} ${c.fix}`);
  }
  return failed ? 1 : 0;
}
