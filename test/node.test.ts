/** The Node adapter on real servers. */

import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry, type NodeAdapterOptions } from "../src/adapters/node";
import { resetWarnings } from "../src/detached";
import { createObserver } from "../src/observer";
import type { PageEvent, RequestEvent } from "../src/index";
import { collect, listen, NAVIGATION, rawRequest, SECRET, snapshot } from "./helpers/http";
import { problems } from "./helpers/schema";
import { until } from "./helpers/victim";

beforeEach(() => {
  resetWarnings();
  vi.unstubAllEnvs();
});

const tokenOf = (headers: http.IncomingHttpHeaders | Headers) => {
  const v = headers instanceof Headers ? headers.get("server-timing") : headers["server-timing"];
  return /wk;desc="([^"]+)"/.exec(String(v))?.[1];
};

async function app(handler: http.RequestListener, opts: NodeAdapterOptions = {}) {
  const { events, sink } = collect();
  const telemetry = agentTelemetry({ siteSecret: SECRET, maxBatchSize: 1, sink, ...opts });
  const server = await listen((req, res) => telemetry(req, res, () => handler(req, res)));
  return { ...server, telemetry, requests: () => events.filter((e): e is RequestEvent => e.kind === "request"), pages: () => events.filter((e): e is PageEvent => e.kind === "page"), events };
}
const html: http.RequestListener = (_req, res) => void res.setHeader("content-type", "text/html").end("<h1>hi</h1>");

describe("a visit from start to end", () => {
  it("gives a request event and a page event with the same token id, both valid", async () => {
    const a = await app(html);
    const page = await rawRequest(a.port, { path: "/pricing?x=1", headers: NAVIGATION });
    const token = tokenOf(page.headers);
    expect(page.body).toBe("<h1>hi</h1>");
    const script = await rawRequest(a.port, { path: "/_a/b.js" });
    expect(script).toMatchObject({ status: 200, headers: { "content-type": "text/javascript; charset=utf-8" } });
    expect(script.body).toContain("sendBeacon");
    const posted = await rawRequest(a.port, { method: "POST", path: "/_a/e", headers: { ...NAVIGATION, "content-type": "application/json" }, body: snapshot({ t: token }) });
    expect(posted.status).toBe(204);
    await until(() => a.events.length === 2);
    expect(a.requests()[0]).toMatchObject({ request: { path: "/pricing", status: 200, contentType: "text/html" }, hint: "browser_pending", env: "development" });
    expect(a.pages()[0]!.binding).toMatchObject({ status: "ok", tokenId: a.requests()[0]!.tokenId, edgeKind: "browser", samePath: true });
    expect(a.pages()[0]!.binding).not.toHaveProperty("sameClient"); // 127.0.0.1 could be anybody behind a proxy.
    expect(a.events.flatMap((e) => problems(e))).toEqual([]);
    a.close();
  });

  it("the beacon can be turned off", async () => {
    const a = await app((_req, res) => void res.writeHead(404).end(), { beacon: false });
    expect((await rawRequest(a.port, { path: "/_a/b.js" })).status).toBe(404);
    a.close();
  });
});

describe("settings from the environment reach the Node adapter", () => {
  it("WEELKIT_SITE_SECRET turns tokens on", async () => {
    vi.stubEnv("WEELKIT_SITE_SECRET", SECRET);
    const a = await app(html, { siteSecret: undefined });
    expect(tokenOf((await rawRequest(a.port, { headers: NAVIGATION })).headers)).toBeTruthy();
    a.close();
  });
});

describe("tokens and the application's own headers", () => {
  it.each<[string, () => http.OutgoingHttpHeaders | string[] | string[][]]>([
    ["an object", () => ({ "content-type": "text/html", "server-timing": "app;dur=1" })],
    ["a list", () => ["content-type", "text/html", "server-timing", "app;dur=1"]],
    ["pairs", () => [["content-type", "text/html"], ["server-timing", "app;dur=1"]]],
  ])("%s used for every response stays as it is, so nobody gets another visitor's token", async (_name, make) => {
    const shared = make();
    const a = await app((_q, s) => void s.writeHead(200, shared as never).end("x"));
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const timing = String((await rawRequest(a.port, { headers: NAVIGATION })).headers["server-timing"]);
      expect(timing.match(/wk;desc/g)).toHaveLength(1);
      seen.add(timing);
    }
    expect(seen.size).toBe(5);
    expect(shared).toEqual(make());
    a.close();
  });

  it("a 304 with pairs of headers still works", async () => {
    const a = await app((_q, s) => void s.writeHead(304, [["etag", '"a"'], ["cache-control", "no-cache"]] as never).end());
    expect(await rawRequest(a.port, { headers: NAVIGATION })).toMatchObject({ status: 304, headers: { etag: '"a"', "cache-control": "no-cache" } });
    a.close();
  });

  it.each<[string, http.RequestListener, RegExp]>([
    ["setHeader", (_q, s) => void s.setHeader("server-timing", "db;dur=5").setHeader("content-type", "text/html").end("x"), /db;dur=5.*wk;desc/],
    ["writeHead with an object", (_q, s) => void s.writeHead(200, { "Content-Type": "text/html", "Server-Timing": "db;dur=5" }).end("x"), /db;dur=5.*wk;desc/],
    ["writeHead with an object, nothing of its own", (_q, s) => void s.writeHead(200, { "Content-Type": "text/html" }).end("x"), /^wk;desc/],
    ["writeHead with a list", (_q, s) => void s.writeHead(200, ["Content-Type", "text/html", "Server-Timing", "db;dur=5"]).end("x"), /db;dur=5.*wk;desc/],
    ["writeHead with a list after setHeader", (_q, s) => void s.setHeader("server-timing", "db;dur=5").writeHead(200, ["Content-Type", "text/html"]).end("x"), /db;dur=5.*wk;desc/],
    ["writeHead with pairs", (_q, s) => void s.writeHead(200, [["Content-Type", "text/html"], ["Server-Timing", "db;dur=5"]] as never).end("x"), /db;dur=5.*wk;desc/],
    ["writeHead with pairs, nothing of its own", (_q, s) => void s.writeHead(200, [...new Headers({ "content-type": "text/html" })] as never).end("x"), /^wk;desc/],
    ["a message and headers", (_q, s) => void s.writeHead(200, "Fine", { "content-type": "text/html" }).end("x"), /^wk;desc/],
  ])("%s", async (_name, handler, want) => {
    const a = await app(handler);
    const res = await rawRequest(a.port, { headers: NAVIGATION });
    expect(res.headers["server-timing"]).toMatch(want);
    expect(res.body).toBe("x");
    a.close();
  });

  it("304 keeps its token and the event names it; scripts and JSON get none", async () => {
    const a = await app((req, res) => {
      if (req.url === "/cached") return void res.writeHead(304).end();
      res.setHeader("content-type", req.url === "/app.js" ? "text/javascript" : "application/json").end("{}");
    });
    const cached = await rawRequest(a.port, { path: "/cached", headers: { ...NAVIGATION, "if-none-match": '"x"' } });
    expect(tokenOf(cached.headers)).toBeTruthy();
    for (const path of ["/app.js", "/data"]) expect((await rawRequest(a.port, { path, headers: NAVIGATION })).headers["server-timing"], path).toBeUndefined();
    await until(() => a.events.length > 0);
    expect(a.requests()).toHaveLength(1);
    expect(a.requests()[0]).toMatchObject({ request: { status: 304, revalidation: true, outcome: "page" }, tokenId: expect.stringMatching(/^[\w-]{16}$/) });
    a.close();
  });
});

describe("HTTP/2", () => {
  it("is served and recorded with the right host", async () => {
    const { events, sink } = collect();
    const telemetry = agentTelemetry({ siteSecret: SECRET, maxBatchSize: 1, sink });
    const server = http2.createServer((req, res) => telemetry(req as never, res as never, () => { res.setHeader("content-type", "text/html"); res.end("two"); }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const client = http2.connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const headers = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
      let got: http2.IncomingHttpHeaders;
      const stream = client.request({ ":path": "/two?a=1", ":authority": "shop.example", ...NAVIGATION });
      stream.on("response", (h) => (got = h)).on("error", reject).on("end", () => resolve(got)).resume();
      stream.end();
    });
    await until(() => events.length === 1);
    expect(tokenOf(headers as http.IncomingHttpHeaders)).toBeTruthy();
    expect(events[0]).toMatchObject({ site: "shop.example", request: { path: "/two", status: 200 }, client: { kind: "browser" } });
    client.close();
    server.close();
  });
});

describe("the request cannot choose its own site or path", () => {
  const send = (port: number, head: string) =>
    new Promise<void>((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.end(`${head}\r\nConnection: close\r\n\r\n`));
      s.on("close", () => resolve()).on("error", () => resolve()).resume();
    });
  it.each([
    ["GET /real HTTP/1.1\r\nHost: evil.example/forged?x=", "unknown.invalid", "/real"],
    ["GET /real HTTP/1.1\r\nHost: a b", "unknown.invalid", "/real"],
    ["GET /real HTTP/1.1\r\nHost: user@evil.example", "unknown.invalid", "/real"],
    ["GET http://evil.example/real HTTP/1.1\r\nHost: shop.example", "shop.example", "/real"],
    ["GET //evil.example/x HTTP/1.1\r\nHost: shop.example", "shop.example", "/evil.example/x"],
    ["GET /a#b/c HTTP/1.1\r\nHost: shop.example", "shop.example", "/a%23b/c"],
  ])("%j", async (head, site, path) => {
    const a = await app(html);
    await send(a.port, `${head}\r\nUser-Agent: GPTBot/1.2`);
    await until(() => a.events.length === 1);
    expect(a.requests()[0]).toMatchObject({ site, request: { path } });
    a.close();
  });
  it("a configured site replaces an unusable Host", async () => {
    const a = await app(html, { site: "shop.example" });
    await send(a.port, "GET / HTTP/1.1\r\nHost: @@@\r\nUser-Agent: GPTBot/1.2");
    await until(() => a.events.length === 1);
    expect(a.requests()[0]!.site).toBe("shop.example");
    a.close();
  });
});

describe("addresses behind proxies", () => {
  it("counts from the right, so a client cannot insert one", async () => {
    const a = await app(html, { trustProxy: 1 });
    const send = (xff: string) => rawRequest(a.port, { headers: { "user-agent": "GPTBot/1.2", "x-forwarded-for": xff, "x-forwarded-proto": "https", "x-forwarded-host": "shop.example" } });
    await send("20.171.206.9, 198.51.100.7:4711");
    await until(() => a.events.length === 1);
    expect(a.requests()[0]).toMatchObject({ site: "shop.example", net: { ip: "198.51.100.7" } });
    expect(a.requests()[0]!.identity!.status).not.toBe("verified");
    a.close();
  });

  it("uses rightmost trusted hop for X-Forwarded-Host/Proto and never falls back to hops[0]", async () => {
    const a = await app(html, { trustProxy: 2 });
    await rawRequest(a.port, {
      headers: {
        host: "origin.example",
        "user-agent": "GPTBot/1.2",
        "x-forwarded-for": "1.1.1.1, 20.171.206.9, 198.51.100.7",
        "x-forwarded-host": "forged.example, shop.example, proxy.internal",
        "x-forwarded-proto": "http, https, http",
      },
    });
    // Fewer hops than trustProxy=2 must fall back to Host/socket instead of trusting hops[0].
    await rawRequest(a.port, {
      headers: {
        host: "real.example",
        "user-agent": "GPTBot/1.2",
        "x-forwarded-for": "20.171.206.9",
        "x-forwarded-host": "forged.example",
        "x-forwarded-proto": "https",
      },
    });
    await until(() => a.events.length === 2);
    expect(a.requests()[0]).toMatchObject({ site: "shop.example" });
    expect(a.requests()[1]).toMatchObject({ site: "real.example" });
    a.close();
  });
});

describe("large bodies", () => {
  it("a 30 MB post to the beacon address is not kept in memory", async () => {
    const a = await app(html);
    const before = process.memoryUsage().arrayBuffers;
    let peak = 0;
    const chunk = Buffer.alloc(1 << 20, 97);
    const status = await new Promise<number>((resolve) => {
      const req = http.request({ port: a.port, host: "127.0.0.1", method: "POST", path: "/_a/e" }, (res) => (res.resume(), resolve(res.statusCode!)));
      let n = 0;
      const more = (): void => {
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
        if (n++ === 30) return void req.end();
        if (req.write(chunk)) setImmediate(more);
        else req.once("drain", more);
      };
      req.on("error", () => resolve(204)); // Closed early is fine too.
      more();
    });
    expect(status).toBe(204);
    expect(peak).toBeLessThan(16 << 20);
    expect(a.events).toEqual([]);
    a.close();
  });
});

describe("requests that end early", () => {
  it("are recorded once, without inventing a status", async () => {
    let answer!: () => void;
    const a = await app((_req, res) => (answer = () => void res.end()));
    const req = http.get({ port: a.port, host: "127.0.0.1", path: "/slow", headers: NAVIGATION }).on("error", () => {});
    await until(() => answer !== undefined);
    req.destroy();
    await until(() => a.events.length === 1);
    answer();
    await new Promise((r) => setTimeout(r, 50));
    expect(a.requests()).toHaveLength(1);
    expect(a.requests()[0]!.request).toMatchObject({ path: "/slow", status: null });
    a.close();
  });
});

describe("an application's error is its own", () => {
  it("runs the handler once and lets the error through", () => {
    const telemetry = agentTelemetry({ sink: collect().sink });
    let runs = 0;
    const req = Object.assign(new http.IncomingMessage(new net.Socket()), { url: "/", method: "GET" });
    expect(() => telemetry(req, new http.ServerResponse(req), () => { runs++; throw new Error("app bug"); })).toThrow("app bug");
    expect(runs).toBe(1);
  });
});

for (const version of ["express4", "express"] as const) {
  describe(version, async () => {
    const { default: express } = (await import(version)) as { default: typeof import("express") };
    const start = async (setup: (e: ReturnType<typeof express>, telemetry: ReturnType<typeof agentTelemetry>) => void) => {
      const { events, sink } = collect();
      const telemetry = agentTelemetry({ siteSecret: SECRET, maxBatchSize: 1, sink });
      const e = express();
      setup(e, telemetry);
      return { events, ...(await listen(e)) };
    };

    it("page events arrive before and after a body parser, whatever their content type", async () => {
      for (const parserFirst of [true, false]) {
        const s = await start((e, t) => {
          if (parserFirst) e.use(express.json());
          e.use(t);
          if (!parserFirst) e.use(express.json());
        });
        for (const type of ["application/json", "text/plain"]) await rawRequest(s.port, { method: "POST", path: "/_a/e", headers: { "content-type": type }, body: snapshot() });
        await until(() => s.events.length === 2);
        expect(s.events.map((e) => e.kind), `parser first: ${parserFirst}`).toEqual(["page", "page"]);
        s.close();
      }
    });

    it("a mounted app records the full path", async () => {
      const s = await start((e, t) => {
        const shop = express();
        shop.use(t);
        shop.get("/item", (_q, r) => void r.type("html").send("x"));
        e.use("/shop", shop);
      });
      await rawRequest(s.port, { path: "/shop/item", headers: NAVIGATION });
      expect((await rawRequest(s.port, { path: "/shop/_a/b.js" })).status).toBe(200);
      expect((await rawRequest(s.port, { method: "POST", path: "/shop/_a/e", headers: { "content-type": "application/json" }, body: snapshot() })).status).toBe(204);
      await until(() => s.events.length === 2);
      expect(s.events[0]).toMatchObject({ request: { path: "/shop/item" } });
      expect(s.events[1]).toMatchObject({ kind: "page" });
      s.close();
    });

    it("a handler that throws answers 500 once and is recorded as an error", async () => {
      let runs = 0;
      const s = await start((e, t) => {
        e.set("env", "test");
        e.use(t);
        e.get("/boom", () => { runs++; throw new Error("app bug"); });
      });
      expect((await rawRequest(s.port, { path: "/boom", headers: NAVIGATION })).status).toBe(500);
      await until(() => s.events.length === 1);
      expect(runs).toBe(1);
      expect(s.events[0]).toMatchObject({ request: { status: 500, outcome: "error" }, hint: "not_a_view" });
      s.close();
    });

    it("reads the MCP method from a parsed body", async () => {
      const s = await start((e, t) => {
        e.use(express.json());
        e.use(t);
        e.post("/mcp", (_q, r) => void r.json({}));
      });
      await rawRequest(s.port, { method: "POST", path: "/mcp", headers: { "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "find", arguments: { q: "PRIVATE" } } }) });
      await until(() => s.events.length === 1);
      expect(s.events[0]).toMatchObject({ mcp: { method: "tools/call", tool: "find" }, hint: "mcp_client" });
      expect(JSON.stringify(s.events)).not.toContain("PRIVATE");
      s.close();
    });
  });
}

describe("what a sender can write into a request", () => {
  it("a User-Agent of 15,000 digits costs next to nothing", async () => {
    const observer = createObserver({ sink: collect().sink });
    const headers = new Headers({ ...NAVIGATION, "user-agent": `Mozilla/5.0 Version/${"1".repeat(15_000)}` });
    let ms = Infinity;
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      await observer.observe({ request: { method: "GET", url: "https://shop.example/", headers }, status: 200, contentType: "text/html", platform: { platform: "node" } });
      ms = Math.min(ms, performance.now() - t);
    }
    expect(ms).toBeLessThan(20); // It was 380 ms.
  });

  it.each(["shop.example:99999", "1.2.3.4.5", "shop.1"])("Host: %s is answered and recorded", async (host) => {
    const a = await app(html);
    expect((await rawRequest(a.port, { headers: { ...NAVIGATION, host } })).status).toBe(200);
    await until(() => a.events.length === 1);
    expect(a.requests()[0]!.site).toBe("unknown.invalid");
    a.close();
  });

  it("a parsed body is read only on an MCP path, and only up to 64 KB", async () => {
    const convert = vi.spyOn(Buffer.prototype, "toString");
    const call = JSON.stringify({ method: "tools/list" });
    const observed = async (path: string, body: Buffer) => {
      const { events, sink } = collect();
      const telemetry = agentTelemetry({ maxBatchSize: 1, sink });
      const s = await listen((req, res) => telemetry(Object.assign(req, { body }), res, () => void res.setHeader("content-type", "application/json").end("{}")));
      await rawRequest(s.port, { method: "POST", path });
      await until(() => events.length === 1);
      s.close();
      return { event: events[0] as RequestEvent, read: convert.mock.contexts.includes(body) };
    };
    expect(await observed("/mcp", Buffer.from(call))).toMatchObject({ event: { mcp: { method: "tools/list" } }, read: true });
    expect((await observed("/upload", Buffer.from(call))).read).toBe(false);
    expect((await observed("/mcp", Buffer.alloc(70_000, 32))).read).toBe(false);
    convert.mockRestore();
  });
});
