/** Adapters built on Request and Response. */

import { gzipSync, gunzipSync } from "node:zlib";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry as astro } from "../src/adapters/astro";
import { withAgentTelemetry } from "../src/adapters/cloudflare";
import { agentTelemetry as hono, type HonoAdapterOptions } from "../src/adapters/hono";
import { createNextProxy, withTelemetry } from "../src/adapters/next";
import { resetWarnings } from "../src/detached";
import type { RequestEvent, TelemetryEvent } from "../src/index";
import { collect, NAVIGATION, rawRequest, SECRET, snapshot } from "./helpers/http";
import { problems } from "./helpers/schema";
import { until } from "./helpers/victim";

const page = (init: ResponseInit = {}) => new Response("<h1>hi</h1>", { headers: { "content-type": "text/html" }, ...init });
const URL_ = "https://shop.example/pricing";
const get = (headers: HeadersInit = NAVIGATION, url = URL_) => new Request(url, { headers });

beforeEach(resetWarnings);
afterEach(() => vi.unstubAllEnvs());

/** A Worker context that lets a test wait for everything handed to `waitUntil`. */
function worker(opts: Parameters<typeof withAgentTelemetry>[1] = {}, fetcher: (r: Request) => Response | Promise<Response> = () => page()) {
  const { events, sink } = collect();
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const wrapped = withAgentTelemetry<unknown>({ fetch: fetcher }, { siteSecret: SECRET, sink, ...opts });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.all(pending); };
  return { events: events as RequestEvent[], settle, fetch: (r: Request, env: unknown = {}) => wrapped.fetch(r, env, ctx) as Promise<Response> };
}
const withCf = (r: Request, cf: object) => Object.assign(r, { cf });

describe("Cloudflare Workers", () => {
  it("cron jobs, queues and email handlers are kept", () => {
    const handler = { fetch: async () => page(), scheduled: async () => {}, queue: async () => {}, email: async () => {} };
    const wrapped = withAgentTelemetry(handler);
    expect(Object.keys(wrapped).sort()).toEqual(["email", "fetch", "queue", "scheduled"]);
    const cronOnly = { scheduled: async () => {} };
    expect(withAgentTelemetry(cronOnly as never)).toBe(cronOnly);
  });

  it("compressed bytes pass through untouched", async () => {
    const zipped = gzipSync("<h1>zipped</h1>");
    const w = worker({}, () => new Response(zipped, { headers: { "content-type": "text/html", "content-encoding": "gzip" } }));
    const res = await w.fetch(get());
    expect(res.headers.get("server-timing")).toMatch(/^wk;desc/);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString()).toBe("<h1>zipped</h1>");
  });

  it("a Worker that throws is recorded as 500, and still throws", async () => {
    const w = worker({}, () => { throw new Error("app bug"); });
    await expect(w.fetch(get())).rejects.toThrow("app bug");
    await w.settle();
    expect(w.events[0]).toMatchObject({ request: { status: 500, outcome: "error" }, tokenId: null });
  });

  it("serves the script, takes page events and reads MCP calls without holding the application up", async () => {
    const w = worker({}, async (r) => Response.json({ got: (await r.json() as { method: string }).method }));
    expect(await (await w.fetch(get({}, "https://shop.example/_a/b.js"))).text()).toContain("sendBeacon");
    expect((await w.fetch(new Request("https://shop.example/_a/e", { method: "POST", body: snapshot() }))).status).toBe(204);
    const call = new Request("https://shop.example/mcp", { method: "POST", body: JSON.stringify({ method: "tools/list" }) });
    expect(await (await w.fetch(call)).json()).toEqual({ got: "tools/list" });
    await w.settle();
    expect(w.events.map((e) => (e as TelemetryEvent).kind)).toEqual(["page", "request"]);
    expect(w.events[1]!.mcp).toEqual({ method: "tools/list" });
    expect(w.events.flatMap((e) => problems(e))).toEqual([]);
  });

  it("stops reading a huge body", async () => {
    let pulled = 0;
    const body = new ReadableStream({ pull: (c) => (pulled++, c.enqueue(new Uint8Array(65_536))) });
    const w = worker();
    const res = await w.fetch(new Request("https://shop.example/_a/e", { method: "POST", body, duplex: "half" } as RequestInit));
    expect(res.status).toBe(204);
    expect(pulled).toBeLessThan(5);
  });

  it("settings come from the Worker's variables", async () => {
    const w = worker({ siteSecret: undefined });
    const res = await w.fetch(get(), { WEELKIT_SITE_SECRET: SECRET, WEELKIT_SITE: "named.example" });
    await w.settle();
    expect(res.headers.get("server-timing")).toMatch(/^wk;desc/);
    expect(w.events[0]!.site).toBe("named.example");
  });

  it("an address in a header counts, because the runtime replaces a client's copy", async () => {
    const w = worker();
    await w.fetch(withCf(get({ "user-agent": "GPTBot/1.2", "cf-connecting-ip": "20.171.206.9" }), { country: "US", asn: 8075 }));
    await w.settle();
    expect(w.events[0]).toMatchObject({ identity: { status: "verified" }, net: { ip: "20.171.206.9", asn: 8075, country: "US" }, platform: { platform: "cloudflare", channel: "in_process" } });
  });
});

describe("Hono", () => {
  const start = async (opts: HonoAdapterOptions = {}, routes: (h: Hono) => void = (h) => void h.get("/pricing", (c) => c.html("<h1>hi</h1>"))) => {
    const { events, sink } = collect();
    const h = new Hono();
    h.use(hono({ siteSecret: SECRET, maxBatchSize: 1, sink, ...opts }));
    routes(h);
    const server = await new Promise<{ port: number; close: () => void }>((resolve) => {
      const s = serve({ fetch: h.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve({ port: info.port, close: () => void s.close() }));
    });
    return { h, events: events as RequestEvent[], ...server };
  };

  it("works on Node, with settings from process.env and one batch queue", async () => {
    vi.stubEnv("WEELKIT_SITE_SECRET", SECRET);
    const s = await start({ siteSecret: undefined });
    for (let i = 0; i < 3; i++) expect((await rawRequest(s.port, { path: "/pricing", headers: NAVIGATION })).headers["server-timing"]).toMatch(/^wk;desc/);
    await until(() => s.events.length === 3);
    expect(s.events[0]!.net.visitorKey).toMatch(/^k_/); // The socket's address was found.
    s.close();
  });

  it("the application's Server-Timing and the token both arrive", async () => {
    const s = await start({}, (h) => void h.get("/pricing", (c) => (c.header("server-timing", "db;dur=5"), c.header("x-own", "1"), c.html("x"))));
    const res = await rawRequest(s.port, { path: "/pricing", headers: NAVIGATION });
    expect(res.headers["server-timing"]).toMatch(/db;dur=5, wk;desc/);
    expect(res.headers["x-own"]).toBe("1");
    s.close();
  });

  it("reads request.cf on Workers", async () => {
    const { events, sink } = collect();
    const h = new Hono();
    h.use(hono({ sink }));
    h.get("/pricing", (c) => c.html("x"));
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} };
    await h.fetch(withCf(get({ "user-agent": "X/1", "cf-connecting-ip": "203.0.113.9" }), { country: "DE", asn: 3320, botManagement: { verifiedBot: true }, verifiedBotCategory: "AI Crawler" }), {}, ctx as never);
    for (let i = 0; i < 3; i++) await Promise.all(pending);
    expect(events[0]).toMatchObject({ net: { country: "DE", asn: 3320 }, identity: { status: "verified", class: "ai_training_crawler" } });
  });

  it("a forged X-Forwarded-For changes nothing until trustProxy is set", async () => {
    const headers = { "user-agent": "GPTBot/1.2", "x-forwarded-for": "20.171.206.9" };
    for (const [opts, status] of [[{}, "claimed"], [{ trustProxy: 1 }, "verified"]] as const) {
      const s = await start(opts);
      await rawRequest(s.port, { path: "/pricing", headers });
      await until(() => s.events.length === 1);
      expect(s.events[0]!.identity!.status).toBe(status);
      s.close();
    }
  });

  it("a handler that throws runs once and is recorded as 500", async () => {
    let runs = 0;
    const s = await start({}, (h) => void h.get("/pricing", () => { runs++; throw new Error("app bug"); }).onError((_e, c) => c.text("sorry", 500)));
    expect((await rawRequest(s.port, { path: "/pricing", headers: NAVIGATION })).status).toBe(500);
    await until(() => s.events.length === 1);
    expect(runs).toBe(1);
    expect(s.events[0]!.request).toMatchObject({ status: 500, outcome: "error" });
    s.close();
  });
});

describe("Astro", () => {
  const run = async (opts: Parameters<typeof astro>[0], contexts: Array<Parameters<ReturnType<typeof astro>>[0]>, next = async () => page()) => {
    const { events, sink } = collect();
    const mw = astro({ siteSecret: SECRET, maxBatchSize: 1, sink, ...opts });
    const out: Response[] = [];
    for (const c of contexts) out.push(await mw(c, next));
    await new Promise((r) => setTimeout(r, 20));
    return { events: events as RequestEvent[], out };
  };

  it("a 404 that Astro renders in a second pass is counted once", async () => {
    const request = get();
    const { events, out } = await run({}, [{ request }, { request }], async () => page({ status: 404 }));
    expect(out).toHaveLength(2);
    expect(events).toHaveLength(1);
  });

  it("prerendered pages are left alone at build time", async () => {
    const { events, out } = await run({}, [{ request: get(), isPrerendered: true, get clientAddress(): string { throw new Error("not available"); } }]);
    expect(events).toEqual([]);
    expect(out[0]!.headers.has("server-timing")).toBe(false);
  });

  it("on Node it reads process.env and sends in batches", async () => {
    vi.stubEnv("WEELKIT_SITE_SECRET", SECRET);
    const batches: number[] = [];
    const mw = astro({ maxBatchSize: 10, sink: { async send(b) { batches.push(b.length); } } });
    for (let i = 0; i < 20; i++) expect((await mw({ request: get() }, async () => page())).headers.get("server-timing")).toMatch(/^wk/);
    await new Promise((r) => setTimeout(r, 30));
    expect(batches).toEqual([10, 10]);
  });
});

describe("Astro on Node", () => {
  it("found live: `localhost` in request.url is not the site", async () => {
    vi.stubEnv("NODE_ENV", "");
    const { events, sink } = collect();
    const mw = astro({ siteSecret: SECRET, publicHosts: ["shop.example"], maxBatchSize: 1, sink });
    const page = new Request("http://localhost:4321/pricing", { headers: { ...NAVIGATION, host: "shop.example" } });
    const res = await mw({ request: page }, async () => new Response("x", { headers: { "content-type": "text/html" } }));
    const t = /desc="([^"]+)"/.exec(res.headers.get("server-timing")!)![1];
    const post = new Request("http://localhost:4321/_a/e", { method: "POST", headers: { ...NAVIGATION, host: "shop.example", origin: "https://shop.example" }, body: snapshot({ t }) });
    expect((await mw({ request: post }, async () => new Response("no", { status: 404 }))).status).toBe(204);
    await until(() => events.length === 2);
    expect(events[0]).toMatchObject({ site: "shop.example", env: "production", request: { path: "/pricing" } });
    expect(events[1]).toMatchObject({ site: "shop.example", binding: { status: "ok", samePath: true } });
  });
});

describe("Next.js", () => {
  const run = async (opts: Parameters<typeof createNextProxy>[0], request: Request, handler: Parameters<typeof withTelemetry>[0] = () => undefined) => {
    const { events, sink } = collect();
    const pending: Promise<unknown>[] = [];
    const res = await withTelemetry(handler, { siteSecret: SECRET, sink, ...opts })(request, { waitUntil: (p: Promise<unknown>) => void pending.push(p) });
    for (let i = 0; i < 4; i++) await Promise.all(pending);
    return { events: events as RequestEvent[], res };
  };
  const local = (path: string, headers: Record<string, string>) => new Request(`http://localhost:3000${path}`, { headers: { host: "shop.example", ...headers } });

  it("self-hosted, the site is the visitor's, not localhost", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NODE_ENV", "production");
    const { events, res } = await run({}, local("/pricing", NAVIGATION));
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.get("server-timing")).toMatch(/^wk;desc/);
    expect(events[0]).toMatchObject({ site: "shop.example", request: { path: "/pricing", status: null }, env: "production" });
    expect(events.flatMap((e) => problems(e))).toEqual([]);
    expect((await run({}, local("/", { ...NAVIGATION, host: "evil.example/x" }))).events[0]!.site).toBe("localhost:3000");
  });

  it("scans and text files are not page views, though the proxy does not see the answer", async () => {
    const outcome = async (path: string) => {
      const { events, res } = await run({}, local(path, { "user-agent": "GPTBot/1.2" }));
      return [events[0]!.request.surface, events[0]!.request.outcome, events[0]!.request.status, res.headers.has("server-timing")];
    };
    expect(await outcome("/wp-login.php")).toEqual(["html", "probe", null, false]);
    expect(await outcome("/ads.txt")).toEqual(["other", "resource", null, false]);
    expect(await outcome("/docs/llms.txt")).toEqual(["llms_txt", "resource", null, false]);
    expect(await outcome("/does-not-exist")).toEqual(["html", "page", null, false]);
  });

  it("JSON routes get no token and no page event", async () => {
    const { events, res } = await run({}, local("/api/items", { accept: "application/json", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }));
    expect(res.headers.has("server-timing")).toBe(false);
    expect(events).toEqual([]);
  });

  it("wraps an existing proxy and keeps its answer", async () => {
    const redirect = await run({}, local("/old", NAVIGATION), () => Response.redirect("https://shop.example/new", 308));
    expect(redirect.res.status).toBe(308);
    expect(redirect.events[0]!.request).toMatchObject({ status: 308, outcome: "redirect" });
    const denied = await run({}, local("/admin", NAVIGATION), () => page({ status: 403 }));
    expect(denied.events[0]!.request).toMatchObject({ status: 403, outcome: "error" });
    expect(denied.res.headers.get("server-timing")).toMatch(/^wk;desc/);
    await expect(run({}, local("/", NAVIGATION), () => { throw new Error("app bug"); })).rejects.toThrow("app bug");
  });

  it("serves the script and takes page events", async () => {
    expect(await (await run({}, local("/_a/b.js", {}))).res.text()).toContain("sendBeacon");
    const post = new Request("http://localhost:3000/_a/e", { method: "POST", body: snapshot(), headers: { host: "shop.example", origin: "https://shop.example" } });
    const { events, res } = await run({}, post);
    expect(res.status).toBe(204);
    expect(events[0]).toMatchObject({ kind: "page", site: "shop.example" });
  });

  describe("Vercel's categories", () => {
    const see = async (extra: Record<string, string>, ua: Record<string, string> = NAVIGATION) =>
      (await run({ platform: "vercel", vercelBotHeaders: "priority_project" }, local("/", { ...ua, ...extra }))).events[0]!;
    it.each(["automated_browser", "ai_crawler", "ai_assistant", "search_engine_crawler", "monitor", "http_client"])("%s is recorded as evidence, not as a verdict", async (category) => {
      const ev = await see({ "x-vercel-bot-category": category });
      expect(ev.client.evidence).toContain(`platform_class_${category}:weak`);
      expect(ev.platform).toMatchObject({ bot: { status: "unverified", category }, automation: { class: category } });
      expect(ev).toMatchObject({ client: { kind: "browser" }, identity: null, hint: "browser_pending" });
    });
    it("a claimed name stays a claim, and the impersonated name is reported", async () => {
      const claimed = await see({ "x-vercel-claimed-bot-name": "Googlebot" });
      expect(claimed.platform!.bot).toEqual({ status: "claimed", name: "Googlebot" });
      expect(claimed.identity?.status).not.toBe("verified");
      const fake = await see({ "x-vercel-bot-status": "impersonation", "x-vercel-claimed-bot-name": "Googlebot" });
      expect(fake).toMatchObject({ identity: { name: "Googlebot", status: "mismatch" }, hint: "automation" });
    });
  });
});

describe("a Host header that is no host", () => {
  it.each(["shop.example:99999", "1.2.3.4.5", "shop.1", "[::::]"])("%s breaks neither Astro nor Next", async (host) => {
    const request = () => new Request("http://localhost:4321/", { headers: { ...NAVIGATION, host, "x-forwarded-host": host } });
    const { events, sink } = collect();
    const mw = astro({ sink, maxBatchSize: 1 });
    expect((await mw({ request: request() } as never, async () => new Response("ok"))).status).toBe(200);
    expect((await createNextProxy({ sink, platform: "self_hosted", maxBatchSize: 1 })(request())).status).toBe(200);
    await until(() => events.length === 2);
    expect(events.map((e) => e.site)).toEqual(["localhost:4321", "localhost:4321"]);
  });
});

describe("Next.js on a server of your own", () => {
  const visit = () => new Request("https://shop.example/", { headers: NAVIGATION });

  it("sends one batch at a time, however slow the receiver is", async () => {
    let open = 0;
    let most = 0;
    const release: Array<() => void> = [];
    const sink = { send: () => (most = Math.max(most, ++open), new Promise<void>((r) => release.push(() => (open--, r())))) };
    const proxy = createNextProxy({ platform: "self_hosted", sink, maxBatchSize: 10, maxQueueSize: 100 });
    for (let i = 0; i < 500; i++) await proxy(visit(), { waitUntil() {} });
    await until(() => open > 0);
    expect(most).toBe(1);
    for (let i = 0; i < 20; i++) (release.shift()?.(), await new Promise((r) => setTimeout(r, 1)));
    expect(most).toBe(1);
  });

  it("without waitUntil, no timer is left behind", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    await createNextProxy({ platform: "self_hosted", sink: collect().sink, flushIntervalMs: 60_000 })(visit());
    await until(() => timers.mock.calls.some(([, ms]) => ms === 60_000));
    expect(timers.mock.calls.map(([, ms]) => ms!).filter((ms) => ms >= 1000)).toEqual([60_000]);
    timers.mockRestore();
  });

  it("waitUntil keeps the process until the event is out", async () => {
    const { events, sink } = collect();
    const pending: Array<Promise<unknown>> = [];
    await createNextProxy({ platform: "self_hosted", sink })(visit(), { waitUntil: (p: Promise<unknown>) => void pending.push(p) });
    for (let i = 0; i < 3; i++) await Promise.all(pending);
    expect(events).toHaveLength(1);
  });

  it("on Vercel each event is sent at once", async () => {
    vi.stubEnv("VERCEL", "1");
    const batches: number[] = [];
    const pending: Array<Promise<unknown>> = [];
    const proxy = createNextProxy({ sink: { async send(b) { batches.push(b.length); } } });
    for (let i = 0; i < 3; i++) await proxy(visit(), { waitUntil: (p: Promise<unknown>) => void pending.push(p) });
    for (let i = 0; i < 3; i++) await Promise.all(pending);
    expect(batches).toEqual([1, 1, 1]);
  });
});

describe("small settings", () => {
  it("beaconPrefix keeps its capitals", async () => {
    const w = worker({ beaconPrefix: "/Stats" });
    expect(await (await w.fetch(get({}, "https://shop.example/Stats/b.js"))).text()).toContain("sendBeacon");
    expect((await w.fetch(new Request("https://shop.example/Stats/e", { method: "POST", body: snapshot() }))).status).toBe(204);
    await w.settle();
    expect(w.events).toHaveLength(1);
  });

  it("a certificate check of your own gets the runtime's request", async () => {
    const seen: unknown[] = [];
    const edge = { mode: "origin_behind", platform: "cloudflare", proof: { type: "mtls", verify: (r: unknown) => (seen.push(r), true) } } as const;
    const w = worker({ edge });
    const request = get(NAVIGATION);
    await w.fetch(request);
    const h = new Hono();
    h.use(hono({ edge, sink: collect().sink }));
    h.get("/pricing", (c) => c.text("x"));
    const incoming = { socket: { remoteAddress: "203.0.113.9" } };
    await h.request("https://shop.example/pricing", {}, { incoming });
    await astro({ edge, sink: collect().sink })({ request } as never, async () => new Response("x"));
    await createNextProxy({ edge, sink: collect().sink })(request);
    expect(seen).toHaveLength(4);
    for (const [i, want] of [request, incoming, request, request].entries()) expect(seen[i], String(i)).toBe(want);
  });
});
