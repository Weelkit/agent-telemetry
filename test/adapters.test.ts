/** What every adapter promises, checked with the same tests for all of them. */

import http from "node:http";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry as astro, agentTelemetryRoutes, ALL } from "../src/adapters/astro";
import { withAgentTelemetry } from "../src/adapters/cloudflare";
import { agentTelemetry as hono } from "../src/adapters/hono";
import { createNextProxy, withTelemetry } from "../src/adapters/next";
import { agentTelemetry as node } from "../src/adapters/node";
import type { AdapterOptions, TelemetryControls } from "../src/adapters/shared";
import { resetWarnings } from "../src/detached";
import { DEFAULT_IP_SNAPSHOT, type PageEvent, type RequestEvent, type TelemetryEvent } from "./helpers/internal";
import { collect, NAVIGATION, SECRET, snapshot } from "./helpers/http";
import { until } from "./helpers/victim";

const SITE = "https://shop.example";
const typeOf = (path: string) => (/\.(?:txt|md)$/.exec(path)?.[0] === ".md" ? "text/markdown" : path.endsWith(".txt") ? "text/plain" : path === "/mcp" ? "application/json" : "text/html");
const html = (path = "/") => new Response("<h1>Prices</h1>", { status: 200, headers: { "content-type": typeOf(path), "x-own": "kept" } });

interface Site {
  ask(path: string, init?: RequestInit): Promise<Response>;
  telemetry: TelemetryControls;
  close?: () => void;
}
type Options = AdapterOptions & Record<string, unknown>;
const request = (path: string, init: RequestInit = {}) => new Request(SITE + path, { headers: NAVIGATION, ...init });

/** The same small application behind each adapter. */
const ADAPTERS: Record<string, (opts: Options) => Site | Promise<Site>> = {
  async node(opts) {
    const telemetry = node(opts);
    const server = http.createServer((req, res) => telemetry(req, res, () => res.writeHead(200, { "content-type": typeOf(req.url!), "x-own": "kept" }).end("<h1>Prices</h1>")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    return {
      telemetry,
      close: () => (server.closeAllConnections(), server.close()),
      ask: (path, init = {}) =>
        new Promise((resolve, reject) => {
          const headers = { host: "shop.example", ...Object.fromEntries(new Headers(init.headers ?? NAVIGATION)) };
          http.request({ port, host: "127.0.0.1", path, method: init.method ?? "GET", headers }, (res) => {
            let body = "";
            res.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => resolve(new Response(res.statusCode === 204 ? null : body, { status: res.statusCode, headers: res.headers as Record<string, string> })));
          }).on("error", reject).end(init.body as string | undefined);
        }),
    };
  },
  hono(opts) {
    const telemetry = hono(opts);
    const app = new Hono().use(telemetry).all("*", (c) => html(c.req.path));
    return { telemetry, ask: async (path, init) => app.fetch(request(path, init)) };
  },
  astro(opts) {
    const telemetry = astro(opts as never);
    return { telemetry, ask: (path, init) => telemetry({ request: request(path, init) }, async () => html(path)) };
  },
  next(opts) {
    const telemetry = withTelemetry((request: Request, _event: unknown) => html(new URL(request.url).pathname), { platform: "self_hosted", ...opts });
    return { telemetry, ask: (path, init) => telemetry(request(path, init), undefined) };
  },
  workers(opts) {
    const telemetry = withAgentTelemetry<unknown>({ fetch: (request) => html(new URL(request.url).pathname) }, opts);
    return { telemetry, ask: async (path, init) => telemetry.fetch(request(path, init), {}, undefined as never) };
  },
};
const each = Object.entries(ADAPTERS).map(([name, start]) => ({ name, start }));

let warn: ReturnType<typeof vi.spyOn>;
const rejections: unknown[] = [];
const onRejection = (err: unknown) => rejections.push(err);
beforeEach(() => {
  resetWarnings();
  rejections.length = 0;
  process.on("unhandledRejection", onRejection);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  process.off("unhandledRejection", onRejection);
  warn.mockRestore();
  vi.unstubAllEnvs();
});
const settle = () => new Promise((r) => setTimeout(r, 25));

describe.each(each)("$name", ({ start }) => {
  const boom = (): never => {
    throw new Error("a mistake in the settings");
  };

  it.each<[string, Options]>([
    ["nowMs", { nowMs: boom }],
    ["redactPath", { redactPath: boom }],
    ["getClientIp", { getClientIp: boom }],
    ["edge.read", { edge: { mode: "origin_behind", platform: "fastly", proof: { type: "private_network" }, read: boom } }],
    ["fetchKeyDirectory", { fetchKeyDirectory: boom }],
    ["sink.send", { sink: { send: boom } }],
    ["a number as siteSecret", { siteSecret: 5 as never }],
    ["a number as beaconPrefix", { beaconPrefix: 5 as never }],
    ["null as publicHosts", { publicHosts: [null] as never }],
    ["null in signers", { signers: [null] as never }],
    ["text as customIpRanges", { customIpRanges: { duckduckbot: 7 } as never }],
  ])("a mistake in %s never reaches a visitor", async (_name, opts) => {
    const site = await start({ siteSecret: SECRET, publicHosts: ["shop.example"], maxBatchSize: 1, sink: { async send() {} }, ...opts });
    const signature = { "signature-agent": '"https://chatgpt.com"', "signature-input": 'sig1=("@authority" "signature-agent");created=1;expires=2;keyid="x";tag="web-bot-auth"', signature: "sig1=:AAAA:" };
    for (const headers of [NAVIGATION, { ...NAVIGATION, ...signature }, { "user-agent": "DuckDuckBot/1.1" }]) {
      const res = await site.ask("/pricing", { headers });
      expect([res.status, res.headers.get("x-own"), await res.text()]).toEqual([200, "kept", "<h1>Prices</h1>"]);
    }
    await settle();
    expect(rejections).toEqual([]);
    site.close?.();
  });

  it("whatever a sink rejects with, the process goes on", async () => {
    const strange = [null, undefined, "text", 0, Object.create(null), { toString: boom }, Object.assign(new Error("x"), { cause: Object.create(null) })];
    for (const reason of strange) {
      const site = await start({ maxBatchSize: 1, maxRetries: 0, sink: { send: () => Promise.reject(reason) } });
      expect((await site.ask("/pricing")).status).toBe(200);
      await site.telemetry.shutdown(200);
      expect(site.telemetry.stats.dropped).toBe(1);
      site.close?.();
    }
    await settle();
    expect(rejections).toEqual([]);
  });

  it("flush() and shutdown() deliver what is waiting, also what was asked for a moment ago", async () => {
    const { events, sink } = collect();
    const site = await start({ siteSecret: SECRET, sink, maxBatchSize: 100, flushIntervalMs: 60_000 });
    await site.telemetry.flush(); // Before the first request there is nothing to send, and nothing to fail.
    await site.ask("/one");
    await site.telemetry.flush();
    expect(events.map((e) => (e as RequestEvent).request.path)).toEqual(["/one"]);
    await site.ask("/two");
    await site.telemetry.shutdown();
    expect(events).toHaveLength(2);
    expect(site.telemetry.stats).toEqual({ queued: 0, delivered: 2, dropped: 0 });
    site.close?.();
  });

  it("the script and its endpoint work below a base path and with a slash at the end", async () => {
    const { events, sink } = collect();
    const site = await start({ siteSecret: SECRET, sink, maxBatchSize: 1 });
    for (const path of ["/_a/b.js", "/_a/b.js/", "/docs/_a/b.js", "/docs/_a/b.js/"]) {
      const res = await site.ask(path);
      expect(res.headers.get("content-type"), path).toMatch(/^text\/javascript/);
      expect(await res.text(), path).toContain("sendBeacon");
    }
    const post = { method: "POST", body: snapshot(), headers: { ...NAVIGATION, "content-type": "application/json", origin: SITE, "sec-fetch-site": "same-origin" } };
    for (const path of ["/_a/e", "/_a/e/", "/docs/_a/e", "/docs/_a/e/"]) expect((await site.ask(path, post)).status, path).toBe(204);
    await until(() => events.length === 4);
    expect(events.map((e) => e.kind)).toEqual(Array(4).fill("page"));
    // A page of the application that only looks similar is not ours.
    expect(await (await site.ask("/docs/data/b.js")).text()).toContain("Prices");
    site.close?.();
  });
});

describe("what was asked for", () => {
  const MCP = { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "node" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' };
  const asked: Array<[string, RequestInit | undefined, string, string]> = [
    ["/pricing", undefined, "html", "page"],
    ["/robots.txt", undefined, "robots_txt", "resource"],
    ["/llms.txt", undefined, "llms_txt", "resource"],
    ["/docs/llms.txt", undefined, "llms_txt", "resource"],
    ["/docs/pricing.md", undefined, "markdown", "page"],
    ["/mcp", MCP, "mcp", "resource"],
  ];
  it.each(each)("is the same on $name", async ({ start }) => {
    const { events, sink } = collect();
    const site = await start({ sink, maxBatchSize: 1 });
    for (const [path, init] of asked) await site.ask(path, init ?? { headers: { "user-agent": "GPTBot/1.3", accept: "*/*" } });
    await until(() => events.length === asked.length);
    const seen = Object.fromEntries((events as RequestEvent[]).map(({ request: r }) => [r.path, [r.surface, r.outcome]]));
    expect(seen).toEqual(Object.fromEntries(asked.map(([path, , surface, outcome]) => [path, [surface, outcome]])));
    site.close?.();
  });
});

describe("middleware that is installed twice counts a visit once", () => {
  it("Node and Hono", async () => {
    const { events, sink } = collect();
    const [a, b] = [node({ sink, maxBatchSize: 1 }), node({ sink, maxBatchSize: 1 })];
    const server = http.createServer((req, res) => a(req, res, () => b(req, res, () => res.setHeader("content-type", "text/html").end("x"))));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`)).text();
    const app = new Hono().use(hono({ sink, maxBatchSize: 1 })).use(hono({ sink, maxBatchSize: 1 })).get("*", () => html());
    await app.fetch(request("/pricing"));
    await settle();
    expect(events).toHaveLength(2);
    expect(warn.mock.calls.filter(([m]) => String(m).includes("installed twice"))).toHaveLength(1);
    server.closeAllConnections();
    server.close();
  });

  it("Next withTelemetry and Astro double-wrapping do not double-count", async () => {
    const { events, sink } = collect();
    const innerNext = withTelemetry((_req: Request, _ev: unknown) => html(), { platform: "self_hosted", sink, maxBatchSize: 1 });
    const outerNext = withTelemetry(innerNext, { platform: "self_hosted", sink, maxBatchSize: 1 });
    await outerNext(request("/pricing"), undefined);

    const a1 = astro({ sink, maxBatchSize: 1 });
    const a2 = astro({ sink, maxBatchSize: 1 });
    const req = request("/docs");
    await a1({ request: req }, () => a2({ request: req }, async () => html()));
    await settle();
    expect(events).toHaveLength(2);
  });

  it("Hono with Vercel request-context on Node/Deno never creates per-request observers from c.env", async () => {
    vi.stubEnv("VERCEL", "1");
    const holder = Symbol.for("@vercel/request-context");
    const pending: Promise<unknown>[] = [];
    (globalThis as Record<symbol, unknown>)[holder] = { get: () => ({ waitUntil: (p: Promise<unknown>) => void pending.push(p) }) };
    try {
      const { events, sink } = collect();
      const mw = hono({ sink });
      const app = new Hono().use(mw).get("*", (c) => c.html("<h1>ok</h1>"));
      for (let i = 0; i < 3; i++) {
        await app.fetch(request(`/p${i}`), { incoming: { socket: { remoteAddress: "203.0.113.9" } }, outgoing: {} });
      }
      await Promise.all(pending);
      expect(events).toHaveLength(3);
      expect(mw.stats.delivered).toBe(3);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[holder];
    }
  });

  it("Cloudflare Workers resolves env bindings even when waitUntil is absent", async () => {
    const { events, sink } = collect();
    const wrapped = withAgentTelemetry<unknown>({ fetch: () => html() }, { sink, maxBatchSize: 1 });
    await wrapped.fetch(request("/"), { WEELKIT_SITE: "from-binding.example" }, undefined as never);
    await wrapped.flush();
    expect(events[0]?.site).toBe("from-binding.example");
  });
});

describe("Workers", () => {
  const ctx = () => {
    const pending: Promise<unknown>[] = [];
    return { waitUntil: (p: Promise<unknown>) => void pending.push(p), settle: async () => { for (let i = 0; i < 5; i++) await Promise.all(pending); } };
  };

  it("a class instance keeps its cron jobs, queues, private fields and own methods", async () => {
    class Shop {
      #orders = 41;
      title = "Shop";
      async fetch() { return new Response(`${this.title} ${this.#orders}`, { headers: { "content-type": "text/html" } }); }
      async scheduled() { return ++this.#orders; }
      async queue(batch: number[]) { return batch.length + this.#orders; }
      get orders() { return this.#orders; }
    }
    class LateShop extends Shop { async email() { return `mail for ${this.title}`; } }
    const { events, sink } = collect();
    const worker = withAgentTelemetry(new LateShop(), { sink }) as LateShop & TelemetryControls;
    const c = ctx();
    expect(await ((await (worker.fetch as (...a: unknown[]) => Promise<Response>)(request("/"), {}, c)).text())).toBe("Shop 41");
    expect(await worker.scheduled()).toBe(42);
    expect(await worker.queue([1, 2])).toBe(44);
    expect(await worker.email()).toBe("mail for Shop");
    expect(worker.orders).toBe(42);
    // The runtime looks for handlers by name.
    for (const name of ["fetch", "scheduled", "queue", "email"]) expect(typeof (worker as never)[name], name).toBe("function");
    await c.settle();
    expect(events).toHaveLength(1);
  });

  it("a class that extends WorkerEntrypoint is watched, and stays that class", async () => {
    class WorkerEntrypoint { constructor(readonly ctx: { waitUntil(p: Promise<unknown>): void }, readonly env: Record<string, string>) {} }
    class Api extends WorkerEntrypoint {
      static region = "eu";
      async fetch(r: Request) { return new Response(`${this.env.NAME} ${new URL(r.url).pathname}`, { headers: { "content-type": "text/html" } }); }
      async add(a: number, b: number) { return a + b; }
    }
    const { events, sink } = collect();
    const Watched = withAgentTelemetry(Api, { sink });
    const c = ctx();
    const api = new Watched(c, { NAME: "api", WEELKIT_SITE: "from-env.example" });
    expect(await (await api.fetch(request("/x"))).text()).toBe("api /x");
    expect(await api.add(1, 2)).toBe(3);
    expect([api instanceof Api, api instanceof WorkerEntrypoint, Watched.name, Watched.region]).toEqual([true, true, "Api", "eu"]);
    await c.settle();
    expect(events[0]).toMatchObject({ site: "from-env.example", request: { path: "/x" } });
  });

  it("outside Cloudflare, an address in a header proves nothing", async () => {
    const GPTBOT_IP = DEFAULT_IP_SNAPSHOT.feeds["openai-gptbot"]!.cidrs[0]!.split("/")[0]!;
    const visit = async (cf: object | undefined) => {
      const { events, sink } = collect();
      const c = ctx();
      const r = request("/", { headers: { "user-agent": "GPTBot/1.3", "cf-connecting-ip": GPTBOT_IP, "cf-ipcountry": "DE", "cf-verified-bot": "true" } });
      if (cf) Object.assign(r, { cf });
      await withAgentTelemetry<unknown>({ fetch: () => html() }, { sink }).fetch(r, {}, c);
      await c.settle();
      return events[0] as RequestEvent;
    };
    const elsewhere = await visit(undefined);
    expect(elsewhere).toMatchObject({ identity: { status: "claimed", edgeCheck: { result: "not_run" } }, platform: null });
    expect(elsewhere.net).toEqual({});
    expect((await visit({ country: "DE" })).identity!.status).toBe("verified");
  });

  it("with the receiver down, visits stop paying for it", async () => {
    const send = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const env = {};
    const worker = withAgentTelemetry<object>({ fetch: () => html() }, { sink: { send } });
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 500 });
    try {
      for (let i = 0; i < 20; i++) {
        const c = ctx();
        await worker.fetch(request(`/${i}`), env, c);
        await c.settle();
      }
    } finally {
      vi.useRealTimers();
    }
    expect(send.mock.calls.length).toBeLessThan(15); // It was 3 for every visit, 60 in all.
  });
});

describe("Astro", () => {
  it("answers its own two addresses on a site whose 404 page is prerendered, and touches no other page", async () => {
    const { events, sink } = collect();
    const mw = astro({ sink, maxBatchSize: 1 });
    const visit = (path: string, init: RequestInit = {}) =>
      mw({ request: request(path, init), isPrerendered: true, get clientAddress(): string { throw new Error("not on prerendered pages"); } }, async () => new Response("Not found", { status: 404, headers: { "content-type": "text/html" } }));
    expect((await visit("/_a/b.js")).status).toBe(200);
    expect((await visit("/_a/e", { method: "POST", body: snapshot(), headers: { origin: SITE } })).status).toBe(204);
    const page = await visit("/missing");
    expect([page.status, page.headers.has("server-timing")]).toEqual([404, false]);
    await until(() => events.length > 0);
    await settle();
    expect(events.map((e) => e.kind)).toEqual(["page"]);
  });

  it("the finished site gets the two addresses as routes, because Astro does not ask the middleware there", () => {
    const routes = (options?: { beaconPrefix?: string }) => {
      const injectRoute = vi.fn();
      agentTelemetryRoutes(options).hooks["astro:config:setup"]({ injectRoute });
      return injectRoute.mock.calls.map(([route]) => route as unknown);
    };
    const entrypoint = "@weelkit/agent-telemetry/astro";
    expect(routes()).toEqual([{ pattern: "/_a/b.js", entrypoint, prerender: false }, { pattern: "/_a/e", entrypoint, prerender: false }]);
    expect(routes({ beaconPrefix: "stats/" })).toMatchObject([{ pattern: "/stats/b.js" }, { pattern: "/stats/e" }]);
    expect(ALL().status).toBe(404);
  });

  it("Astro.rewrite() is one visit", async () => {
    const { events, sink } = collect();
    const mw = astro({ siteSecret: SECRET, sink, maxBatchSize: 1 });
    const locals = {};
    const res = await mw({ request: request("/old"), locals }, () => mw({ request: request("/new"), locals }, async () => html()));
    expect(res.headers.get("server-timing")!.match(/wk;desc/g)).toHaveLength(1);
    await mw({ request: request("/next-visit"), locals: {} }, async () => html());
    await settle();
    expect(events.map((e) => (e as RequestEvent).request.path)).toEqual(["/old", "/next-visit"]);
  });
});

describe("Vercel keeps the function awake until the event is out", () => {
  const holder = Symbol.for("@vercel/request-context");
  afterEach(() => void delete (globalThis as Record<symbol, unknown>)[holder]);

  it.each(["astro", "hono", "node"])("%s", async (name) => {
    vi.stubEnv("VERCEL", "1");
    const pending: Promise<unknown>[] = [];
    (globalThis as Record<symbol, unknown>)[holder] = { get: () => ({ waitUntil: (p: Promise<unknown>) => void pending.push(p) }) };
    const events: TelemetryEvent[] = [];
    // The receiver takes its time, as over a network.
    const sink = { send: async (batch: TelemetryEvent[]) => { await new Promise((r) => setTimeout(r, 40)); events.push(...batch); } };
    const site = await ADAPTERS[name]!({ sink, maxBatchSize: 100, flushIntervalMs: 60_000 });
    await site.ask("/pricing");
    expect(pending.length).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) await Promise.all(pending);
    expect(events).toHaveLength(1);
    site.close?.();
  });
});

describe("Next.js", () => {
  it("the proxy that is exported ready to use has flush and shutdown, too", async () => {
    const proxy = createNextProxy();
    expect([typeof proxy.flush, typeof proxy.shutdown, proxy.stats]).toEqual(["function", "function", { queued: 0, delivered: 0, dropped: 0 }]);
  });
});

describe("a landing page and the page event", () => {
  it("say the same about one visit on every adapter", async () => {
    for (const { name, start } of each) {
      const { events, sink } = collect();
      const site = await start({ siteSecret: SECRET, sink, maxBatchSize: 1 });
      const res = await site.ask("/pricing");
      const token = /wk;desc="([^"]+)"/.exec(res.headers.get("server-timing") ?? "")?.[1];
      await site.ask("/_a/e", { method: "POST", body: snapshot({ t: token }), headers: { ...NAVIGATION, "content-type": "application/json", origin: SITE, "sec-fetch-site": "same-origin" } });
      await until(() => events.length === 2);
      const landing = events.find((e): e is RequestEvent => e.kind === "request")!;
      const view = events.find((e): e is PageEvent => e.kind === "page")!;
      expect(view.binding, name).toMatchObject({ status: "ok", tokenId: landing.tokenId, samePath: true, edgeKind: "browser" });
      site.close?.();
    }
  });
});
