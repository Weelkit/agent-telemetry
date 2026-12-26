/** Visit tokens and page events. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSyncMinter } from "../src/adapters/node";
import { resetWarnings } from "../src/detached";
import type { Binding, ObserverOptions } from "../src/index";
import { computeVisitorKey, cloudflareVerdict, createObserver, DEFAULT_IP_SNAPSHOT, defaultKeyStore, mintVisitToken, readVisitToken, base64UrlToBytes, bytesToBase64Url } from "./helpers/internal";
import { problems } from "./helpers/schema";
import { directory, makeKey, sign } from "./helpers/sign";
import { consoleSink } from "../src/sinks/console";
import { CHROME_UA, NAVIGATION, SECRET, snapshot } from "./helpers/http";

const NOW = 1_800_000_000_000;
const SHOP = "https://shop.example";
const IP = "203.0.113.9";
const facts = { edgeKind: "browser" } as const;
const subject = { host: "shop.example", path: "/pricing", clientIp: IP, userAgent: CHROME_UA };
const MINUTE = 60_000;

const observer = (o: ObserverOptions = {}) => createObserver({ siteSecret: SECRET, nowMs: () => NOW, sink: { async send() {} }, ...o });
const platform = (clientIp = IP) => ({ platform: "node" as const, clientIp });
/** Loads a page like `headers` says and returns the token it was given. */
const load = async (headers: Record<string, string>, over: { path?: string; status?: number | null; contentType?: string | null; ip?: string } = {}) =>
  observer().mintToken({
    request: { method: "GET", url: SHOP + (over.path ?? "/pricing"), headers: new Headers(headers) },
    status: over.status === undefined ? 200 : over.status,
    contentType: over.contentType === undefined ? "text/html" : over.contentType,
    platform: platform(over.ip),
  });
const post = async (body: string, over: { headers?: Record<string, string>; ip?: string; options?: ObserverOptions; url?: string } = {}) =>
  observer(over.options).observePage({
    body,
    request: { method: "POST", url: over.url ?? `${SHOP}/_a/e`, headers: new Headers({ "user-agent": CHROME_UA, ...over.headers }) },
    platform: platform(over.ip),
  });

beforeEach(() => (resetWarnings(), defaultKeyStore.clear()));

describe("visit tokens", () => {
  it("round-trip what the server saw", async () => {
    const { token, tokenId, serverTiming } = await mintVisitToken(SECRET, { edgeKind: "automated", speculative: true, statusUnknown: true, errorPage: true }, subject, NOW);
    expect(serverTiming).toBe(`wk;desc="${token}"`);
    expect(token).toMatch(/^wk2\.[\w-]{50}$/);
    expect(await readVisitToken(SECRET, token, subject, NOW + 5000)).toEqual({
      status: "ok", tokenId, ageSec: 5, edgeKind: "automated", speculative: true, statusUnknown: true, errorPage: true, samePath: true, sameClient: true,
    } satisfies Binding);
  });

  it("the Node adapter's synchronous version makes tokens that the shared reader opens", async () => {
    const { token } = createSyncMinter(SECRET)({ facts: { edgeKind: "browser", speculative: true }, subject }, NOW);
    expect(await readVisitToken(SECRET, token, subject, NOW)).toMatchObject({ status: "ok", edgeKind: "browser", speculative: true, samePath: true, sameClient: true });
  });

  it("age is information; only after 48 hours does a token expire", async () => {
    const { token } = await mintVisitToken(SECRET, facts, subject, NOW);
    expect(await readVisitToken(SECRET, token, subject, NOW + 31 * MINUTE)).toMatchObject({ status: "ok", ageSec: 1860 });
    expect(await readVisitToken(SECRET, token, subject, NOW + 47 * 60 * MINUTE)).toMatchObject({ status: "ok" });
    // Then it no longer says which visit it was, only how old it is in days. Otherwise it would work like a cookie.
    const old = await readVisitToken(SECRET, token, subject, NOW + 49 * 60 * MINUTE);
    expect(old).toMatchObject({ status: "expired", edgeKind: "browser", ageSec: 2 * 86_400 });
    expect(old).not.toHaveProperty("tokenId");
    // Two servers rarely agree on the time to the second.
    expect(await readVisitToken(SECRET, token, subject, NOW - 2 * MINUTE)).toMatchObject({ status: "ok", ageSec: 0 });
  });

  it("changing any byte, the host or the secret makes it bad", async () => {
    const { token } = await mintVisitToken(SECRET, facts, subject, NOW);
    const raw = base64UrlToBytes(token.slice(4))!;
    for (let i = 0; i < raw.length; i++) {
      const changed = raw.slice();
      changed[i]! ^= 1;
      expect(await readVisitToken(SECRET, `wk2.${bytesToBase64Url(changed)}`, subject, NOW), `byte ${i}`).toEqual({ status: "bad" });
    }
    expect(await readVisitToken(SECRET, token, { ...subject, host: "evil.example" }, NOW)).toEqual({ status: "bad" });
    expect(await readVisitToken(SECRET.replace("0", "1"), token, subject, NOW)).toEqual({ status: "bad" });
    for (const junk of ["", "wk2.", "wk1.AAAA", "wk2.A", `wk2.${"A".repeat(50)}`, `wk2.${"A".repeat(5000)}`, "wk2.!!!!"]) {
      expect(await readVisitToken(SECRET, junk, subject, NOW), junk.slice(0, 20)).toEqual({ status: "bad" });
    }
  });

  it("two tokens never look alike, and none shows how its owner was classified", async () => {
    const make = async (edgeKind: "browser" | "automated") => (await mintVisitToken(SECRET, { edgeKind }, subject, NOW)).token;
    const tokens = new Set(await Promise.all([make("browser"), make("browser"), make("automated"), make("automated")]));
    expect(tokens.size).toBe(4);
    expect(new Set([...tokens].map((t) => t.length)).size).toBe(1);
  });
});

describe("changing the site secret", () => {
  it("visitors who are on the site at that moment stay bound", async () => {
    const { token, tokenId } = await mintVisitToken(SECRET, facts, subject, NOW);
    const next = "another-secret-0123456789abcdef01";
    const binding = async (options: ObserverOptions) => (await post(snapshot({ t: token }), { options }))!.binding;
    expect(await binding({ siteSecret: next })).toEqual({ status: "bad" });
    expect(await binding({ siteSecret: next, previousSiteSecrets: [SECRET] })).toMatchObject({ status: "ok", tokenId });
    expect(await binding({ siteSecret: next, previousSiteSecrets: ["short"] })).toEqual({ status: "bad" });
  });
});

describe("a token is issued for pages, and for nothing else", () => {
  it("covers HTML, error pages, 304 and responses not known yet", async () => {
    expect(await load(NAVIGATION)).not.toBeNull();
    expect(await load(NAVIGATION, { status: 304, contentType: null })).not.toBeNull();
    const read = async (over: Parameters<typeof load>[1]) => (await post(snapshot({ t: (await load(NAVIGATION, over))!.token })))!.binding;
    expect(await read({ status: 404 })).toMatchObject({ status: "ok", errorPage: true });
    expect(await read({ status: null, contentType: null })).toMatchObject({ status: "ok", statusUnknown: true });
  });

  it.each([
    ["a script", { path: "/app.js", contentType: "text/javascript" }],
    ["a missing script answered with an HTML page", { path: "/app.js", status: 404 }],
    ["JSON", { path: "/api/items", contentType: "application/json" }],
    ["a redirect", { status: 302 }],
    ["a revalidated image", { path: "/logo.png", status: 304, contentType: null }],
    ["the SDK's own route", { path: "/_a/b.js" }],
  ])("not for %s", async (_name, over) => {
    expect(await load(NAVIGATION, over)).toBeNull();
  });

  it("not for framework data, for POST, or without a secret", async () => {
    expect(await load({ ...NAVIGATION, rsc: "1" }, { status: null, contentType: null })).toBeNull();
    expect(await load({ ...NAVIGATION, "next-router-prefetch": "1" }, { status: null, contentType: null })).toBeNull();
    const request = { method: "POST", url: SHOP, headers: new Headers(NAVIGATION) };
    expect(await observer().mintToken({ request, status: 200, contentType: "text/html", platform: platform() })).toBeNull();
    expect(await observer({ siteSecret: undefined }).mintToken({ request: { ...request, method: "GET" }, status: 200, contentType: "text/html", platform: platform() })).toBeNull();
  });
});

describe("what a page event proves", () => {
  it("a browser that loads a page and reports it is bound", async () => {
    const visit = (await load(NAVIGATION))!;
    const ev = (await post(snapshot({ t: visit.token })))!;
    expect(ev).toMatchObject({
      v: 3, kind: "page", site: "shop.example",
      page: { instance: "abcdefghijkl", seq: 0, path: "/pricing", nav: "load", embedded: false, visibleMs: 1000, scrollPct: 25, interacted: true, automation: 0 },
      binding: { status: "ok", tokenId: visit.tokenId, edgeKind: "browser", samePath: true, sameClient: true },
    });
    expect(JSON.stringify(ev)).not.toContain(visit.token);
  });

  it("curl that fetches a page and then posts a snapshot is still automated", async () => {
    const { token } = (await load({ "user-agent": "curl/8.14.1", accept: "*/*" }))!;
    expect((await post(snapshot({ t: token })))!.binding).toMatchObject({ status: "ok", edgeKind: "automated" });
    const bot = (await load({ ...NAVIGATION, "user-agent": `${CHROME_UA} GPTBot/1.2` }))!;
    expect((await post(snapshot({ t: bot.token })))!.binding).toMatchObject({ edgeKind: "automated" });
  });

  it("an opened prerendered page needs no request event to be understood", async () => {
    const { token } = (await load({ ...NAVIGATION, "sec-purpose": "prefetch;prerender" }))!;
    expect((await post(snapshot({ t: token, y: "prerender" })))!).toMatchObject({
      page: { nav: "prerender" },
      binding: { status: "ok", edgeKind: "browser", speculative: true },
    });
  });

  it("one token sent from many addresses for many invented paths is marked", async () => {
    const { token } = (await load(NAVIGATION))!;
    for (let i = 1; i <= 20; i++) {
      const ev = await post(snapshot({ t: token, p: `/invented-${i}`, n: `instance${i}` }), { ip: `198.51.100.${i}` });
      expect(ev!.binding).toMatchObject({ status: "ok", samePath: false, sameClient: false });
    }
  });

  it("sameClient stays open when the address may not be the visitor's own", async () => {
    const { token } = (await load(NAVIGATION))!;
    const binding = async (clientIp: string | undefined, headers: Record<string, string> = {}, over = {}) =>
      (await observer().observePage({
        body: snapshot({ t: token }),
        request: { method: "POST", url: `${SHOP}/_a/e`, headers: new Headers({ "user-agent": CHROME_UA, ...headers }) },
        platform: { platform: "node", clientIp, ...over },
      }))!.binding;
    expect(await binding(IP)).toHaveProperty("sameClient", true);
    expect(await binding("198.51.100.7")).toHaveProperty("sameClient", false);
    expect(await binding(IP, { "x-forwarded-for": `${IP}, 10.0.0.1` })).toHaveProperty("sameClient", true);
    expect(await binding(IP, { "x-forwarded-for": "10.0.0.1" }, { edge: { platform: "cloudflare", channel: "attested_header", clientIp: IP } })).toHaveProperty("sameClient", true);
    for (const b of [
      await binding(undefined),
      await binding("10.0.0.1"),
      await binding(IP, {}, { clientIpUnproven: true }),
      await binding(IP, { "x-forwarded-for": "198.51.100.7" }), // A proxy nobody told us about.
    ]) {
      expect(b.status).toBe("ok");
      expect(b).not.toHaveProperty("sameClient");
    }
  });

  it("a path is what a browser would report, not a second line in a log", async () => {
    for (const p of ["/a\nforged", "/a\u0000", "/a b", "/\u2028", "/\x1b[2J"]) expect(await post(snapshot({ p })), JSON.stringify(p)).toBeNull();
    expect((await post(snapshot({ p: "/caf%C3%A9/a%0Ab" })))!.page.path).toMatch(/^\/caf/);
    const lines: string[] = [];
    const ev = (await post(snapshot()))!;
    await consoleSink((l) => lines.push(l)).send([{ ...ev, page: { ...ev.page, path: "/a\nforged\x1b[2J" } }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\x00-\x1f]/);
  });

  it("publicHosts may be written as addresses", async () => {
    const headers = { origin: "https://shop.example", "sec-fetch-site": "" };
    for (const publicHosts of [["shop.example"], ["https://shop.example"], ["https://SHOP.example/"]]) {
      expect(await post(snapshot(), { url: "http://10.0.0.5:3000/_a/e", headers, options: { publicHosts } }), publicHosts[0]).not.toBeNull();
    }
    expect(await post(snapshot(), { url: "http://10.0.0.5:3000/_a/e", headers, options: { publicHosts: ["other.example"] } })).toBeNull();
  });

  it("no token, a forged token and no secret are three different things", async () => {
    expect((await post(snapshot()))!.binding).toEqual({ status: "absent" });
    for (const t of ["wk1.forged", "wk2.forged", 7, {}]) expect((await post(snapshot({ t })))!.binding, String(t)).toEqual({ status: "bad" });
    const { token } = (await load(NAVIGATION))!;
    expect((await post(snapshot({ t: token }), { options: { siteSecret: undefined } }))!.binding).toEqual({ status: "unchecked" });
  });
});

describe("where a visit came from", () => {
  const referral = async (over: Record<string, unknown>, more: Parameters<typeof post>[1] = {}) => (await post(snapshot(over), more))!.referral;

  it.each([
    ["ChatGPT on the web", { r: "https://chatgpt.com" }, { source: "chatgpt", via: "referrer" }],
    ["ChatGPT on Android", { r: "android-app://com.openai.chatgpt" }, { source: "chatgpt", via: "referrer" }],
    ["ChatGPT on an iPhone, which sends no referrer", { u: "chatgpt.com" }, { source: "chatgpt", via: "utm" }],
    ["Gemini", { r: "https://gemini.google.com" }, { source: "gemini", via: "referrer" }],
    ["Perplexity", { r: "https://www.perplexity.ai" }, { source: "perplexity", via: "referrer" }],
    ["Copilot", { r: "https://copilot.microsoft.com" }, { source: "copilot", via: "referrer" }],
    ["Microsoft 365 Copilot", { r: "https://cr.m365copilotapp.svc.cloud.microsoft" }, { source: "copilot", via: "referrer" }],
    ["an AI answer of Google in the UK", { r: "https://www.google.com", m: "googsrc=ai-uk" }, { source: "google_ai", via: "marker" }],
    ["the same in Google's app", { r: "android-app://com.google.android.googlequicksearchbox", m: "googsrc=ai-uk" }, { source: "google_ai", via: "marker" }],
    ["an advertisement in ChatGPT with the advertiser's own tag", { u: "autumn_sale", m: "oppref" }, { source: "chatgpt", via: "marker", paid: true }],
    ["the same with a referrer", { r: "https://chatgpt.com", u: "chatgpt.com", m: "oppref" }, { source: "chatgpt", via: "referrer", paid: true }],
    ["a page opened before it was asked for", { r: "https://chatgpt.com", y: "prerender" }, { source: "chatgpt", via: "referrer" }],
  ])("%s", async (_name, over, expected) => {
    expect(await referral(over)).toEqual(expected);
  });

  it.each([
    ["nothing known, as in the Claude and Gemini apps", {}],
    ["a tagged link found with a search engine", { r: "https://www.google.com", u: "chatgpt.com" }],
    ["a tagged link on the site itself", { r: SHOP, u: "chatgpt.com" }],
    ["a tagged link on the site's other name", { r: "https://www.shop.example", u: "chatgpt.com" }],
    ["an ad link that somebody copied into a forum", { r: "https://forum.example", m: "oppref" }],
    ["any program built on OpenAI's API", { u: "openai" }],
    ["a page that was loaded again", { r: "https://chatgpt.com", y: "reload" }],
    ["the back button", { r: "https://chatgpt.com", y: "back_forward" }],
    ["a page that the browser had kept whole", { r: "https://chatgpt.com", y: "bfcache" }],
    ["a step inside a single-page app", { r: "https://chatgpt.com", y: "spa" }],
    ["a frame, where the referrer is the page around it", { r: "https://chatgpt.com", e: 1 }],
    ["a browser that says webdriver", { r: "https://chatgpt.com", at: 1 }],
    ["a marker that no script sends", { m: "oppref=secret-click-id" }],
  ])("not from an AI product: %s", async (_name, over) => {
    expect((await post(snapshot(over)))!).not.toHaveProperty("referral");
  });

  it("a program that posts a page event was not sent by anybody", async () => {
    for (const ua of ["curl/8.14.1", CHROME_UA.replace("Chrome/", "HeadlessChrome/"), "GPTBot/1.3"]) expect(await referral({ r: "https://chatgpt.com" }, { headers: { "user-agent": ua } }), ua).toBeUndefined();
  });

  it("the site itself is not a referrer, also behind a proxy that changes the Host header", async () => {
    expect((await post(snapshot({ r: SHOP })))!.page).not.toHaveProperty("referrerOrigin");
    expect((await post(snapshot({ r: "https://www.shop.example" })))!.page).not.toHaveProperty("referrerOrigin");
    expect((await post(snapshot({ r: "https://news.example" })))!.page.referrerOrigin).toBe("https://news.example");
    const url = "http://localhost:3000/_a/e";
    for (const more of [{ url, headers: { "sec-fetch-site": "same-origin", origin: SHOP } }, { url, options: { publicHosts: ["shop.example"] } }] as Array<Parameters<typeof post>[1]>) {
      const ev = (await post(snapshot({ r: SHOP, u: "chatgpt.com" }), more))!;
      expect(ev.page).not.toHaveProperty("referrerOrigin");
      expect(ev).not.toHaveProperty("referral");
    }
  });

  it("a visitor who gets a page from the cache keeps their own referral", async () => {
    // Somebody else's request filled the cache, so the visitor's own never reached the server.
    const { token } = (await load({ "user-agent": "curl/8.14.1" }, { ip: "198.51.100.7" }))!;
    expect(await post(snapshot({ t: token, r: "https://chatgpt.com" }))).toMatchObject({ referral: { source: "chatgpt" }, binding: { status: "ok", sameClient: false } });
  });
});

describe("who posts a page event", () => {
  const FRESH = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) + MINUTE;
  const GOOGLEBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/143.0.0.0 Safari/537.36";
  const googleIp = DEFAULT_IP_SNAPSHOT.feeds["google-common"]!.cidrs.find((c) => !c.includes(":"))!.split("/")[0]!;
  const options = { nowMs: () => FRESH, publicHosts: ["shop.example"] };

  it("a crawler that runs the page is named, also when the page came from a cache", async () => {
    const { token } = (await load(NAVIGATION))!;
    const ev = (await post(snapshot({ t: token, r: "https://chatgpt.com" }), { headers: { "user-agent": GOOGLEBOT }, ip: googleIp, options }))!;
    expect(ev).toMatchObject({ identity: { name: "Googlebot", operator: "google", class: "search_crawler", status: "verified", edgeCheck: { method: "ip_snapshot", result: "match" } }, page: { automation: 4 } });
    expect(ev).not.toHaveProperty("referral");
    expect(problems(ev)).toEqual([]);
    // As in request events, somebody who is named gets no pseudonym. The address stays here.
    expect(ev.net).toEqual({});
    expect(JSON.stringify(ev)).not.toContain(googleIp);
    expect((await post(snapshot(), { headers: { "user-agent": GOOGLEBOT }, ip: "198.51.100.7", options }))!.identity?.status).not.toBe("verified");
  });

  it("an agent that signs what its browser sends is known by its signature, though it looks like Chrome", async () => {
    const key = await makeKey();
    const headers = Object.fromEntries(await sign({ key, url: `${SHOP}/_a/e`, method: "POST", nowSec: Math.floor(FRESH / 1000) }));
    const ev = (await post(snapshot(), { headers, options: { ...options, fetchKeyDirectory: async () => directory([key.jwk]) } }))!;
    expect(ev).toMatchObject({ identity: { operator: "openai", class: "ai_agent", status: "verified", edgeCheck: { method: "signature" } }, page: { automation: 4 } });
    expect(problems(ev)).toEqual([]);
    const off = (await post(snapshot(), { headers, options: { ...options, verifySignatures: false } }))!;
    expect(off).not.toHaveProperty("identity");
  });

  it("an agent that a trusted platform has recognised is known by that", async () => {
    const edge = cloudflareVerdict({ verifiedBotCategory: "AI Assistant", botManagement: { verifiedBot: true } }, IP);
    const ev = (await observer().observePage({ body: snapshot(), request: { method: "POST", url: `${SHOP}/_a/e`, headers: new Headers({ "user-agent": CHROME_UA }) }, platform: { platform: "cloudflare", clientIp: IP, edge } }))!;
    expect(ev).toMatchObject({ identity: { status: "verified", class: "ai_user_fetch", edgeCheck: { method: "platform" } }, page: { automation: 4 } });
  });

  it("a browser is nobody in particular", async () => {
    const ev = (await post(snapshot()))!;
    expect(ev).not.toHaveProperty("identity");
    expect(ev.net.visitorKey).toBeTruthy();
  });

  it("a page that was asked for by somebody who names an agent has a token that says so", async () => {
    const { token } = (await load({ ...NAVIGATION, "signature-agent": '"https://agent.example"' }))!;
    expect((await post(snapshot({ t: token })))!.binding.edgeKind).toBe("automated");
  });
});

describe("only this site's pages may report", () => {
  it.each([
    [{ "sec-fetch-site": "cross-site", origin: "https://evil.example" }, false],
    [{ "sec-fetch-site": "same-site", origin: "https://other.shop.example" }, false],
    [{ origin: "https://evil.example" }, false],
    [{ origin: "null" }, false],
    [{ "sec-fetch-site": "same-origin", origin: "https://shop.example" }, true],
    [{ origin: "https://shop.example" }, true],
    [{}, true],
  ] as Array<[Record<string, string>, boolean]>)("%j: %s", async (headers, accepted) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await post(snapshot(), { headers })) !== null).toBe(accepted);
    vi.restoreAllMocks();
  });

  it("works behind a proxy that changes the Host header", async () => {
    const url = "http://localhost:3000/_a/e";
    expect(await post(snapshot(), { url, headers: { "sec-fetch-site": "same-origin", origin: SHOP } })).not.toBeNull();
    expect(await post(snapshot(), { url, headers: { origin: SHOP }, options: { publicHosts: ["shop.example"] } })).not.toBeNull();
  });
});

describe("reading what the browser posted", () => {
  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["an old version", snapshot({ v: 1 })],
    ["no instance", snapshot({ n: "" })],
    ["a path that is a URL", snapshot({ p: "https://evil.example/" })],
    ["an address instead of a path", snapshot({ p: "mailto:a@b.example" })],
    ["a time that is not a step", snapshot({ vis: 1234 })],
    ["a negative sequence", snapshot({ q: -1 })],
    ["too much", snapshot({ x: "a".repeat(5000) })],
  ])("refuses %s", async (_name, body) => {
    expect(await post(body)).toBeNull();
  });

  it("drops single fields that a script did not write", async () => {
    const ev = await post(snapshot({ r: "javascript:alert(1)", u: "jane@example.com", ah: "<b>", at: 255, y: "teleport", e: 5 }));
    expect(ev!.page).toEqual({ instance: "abcdefghijkl", seq: 0, path: "/pricing", nav: "load", embedded: false, visibleMs: 1000, scrollPct: 25, interacted: true, automation: 3 });
  });

  it("a program that posts a page event is recognised by the headers of that post", async () => {
    // The page itself may have come from a cache that a person had filled.
    const { token } = (await load(NAVIGATION))!;
    const bits = async (userAgent: string) => (await post(snapshot({ t: token }), { headers: { "user-agent": userAgent } }))!.page.automation;
    expect(await bits(CHROME_UA)).toBe(0);
    for (const ua of ["curl/8.14.1", "python-requests/2.32.3", CHROME_UA.replace("Chrome/", "HeadlessChrome/"), "GPTBot/1.3", `${CHROME_UA} Agent-NovaAct/0.9`]) expect(await bits(ua), ua).toBe(4);
    expect(await bits("Mozilla/5.0 (Linux; Android 7.0; M bot 60 Build/NRD90M) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/58.0.3029.83 Mobile Safari/537.36")).toBe(0);
  });

  it("the browser's own copy of a page is recorded as that", async () => {
    expect((await post(snapshot({ c: 1 })))!).toMatchObject({ page: { cached: true }, binding: { status: "absent" } });
    expect((await post(snapshot()))!.page).not.toHaveProperty("cached");
  });

  it("a page inside a frame is marked", async () => {
    expect((await post(snapshot({ e: 1 })))!.page.embedded).toBe(true);
  });
});

describe("visitor keys", () => {
  it("are the same all day and different the next", async () => {
    const key = (at: number, ip = IP) => computeVisitorKey(SECRET, at, ip, CHROME_UA, "shop.example");
    const midnight = Math.ceil(NOW / 86_400_000) * 86_400_000;
    expect(await key(midnight - 1)).toBe(await key(NOW));
    expect(await key(midnight)).not.toBe(await key(NOW));
    expect(await key(NOW, "203.0.113.10")).not.toBe(await key(NOW));
    expect(await key(NOW)).toMatch(/^k_[\w-]{11}$/);
  });

  it("a request and the page event of the same visitor share one", async () => {
    const request = { method: "GET", url: `${SHOP}/pricing`, headers: new Headers(NAVIGATION) };
    const ev = await observer().observe({ request, status: 200, contentType: "text/html", platform: platform() });
    expect(ev!.net.visitorKey).toBe((await post(snapshot()))!.net.visitorKey);
  });

  it("no address, nor part of one, is sent for a visitor", async () => {
    const request = { method: "GET", url: `${SHOP}/pricing`, headers: new Headers(NAVIGATION) };
    const ev = await observer().observe({ request, status: 200, contentType: "text/html", platform: platform() });
    expect(Object.keys(ev!.net)).toEqual(["visitorKey"]);
    expect(JSON.stringify([ev, await post(snapshot())])).not.toContain("203.0.113");
  });

  it("a secret that could be guessed is refused, with a command to make a good one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const weak = observer({ siteSecret: "x" });
    const request = { method: "GET", url: SHOP, headers: new Headers(NAVIGATION) };
    expect(await weak.mintToken({ request, status: 200, contentType: "text/html", platform: platform() })).toBeNull();
    expect((await weak.observe({ request, status: 200, contentType: "text/html", platform: platform() }))!.net.visitorKey).toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toContain("openssl rand -hex 32");
    warn.mockRestore();
  });
});
