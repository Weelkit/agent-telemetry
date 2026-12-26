/** The command line tool as people run it. Uses `dist/`. */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentTelemetry, type NodeAdapterOptions } from "../src/adapters/node";
import { examine, type Check } from "../src/cli/doctor";
import { startInspector } from "../src/cli/inspect";
import { inspectorPage } from "../src/cli/inspector-page";
import { ndjsonSink } from "../src/index";
import { collect, listen, rawRequest, SECRET } from "./helpers/http";
import { until } from "./helpers/victim";

const cli = path.resolve(__dirname, "../dist/cli.js");
const run = (args: string[], env: Record<string, string> = {}, input?: string) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = execFile(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" }, (err, out, stderr) => resolve({ code: err ? Number(err.code) : 0, out, err: stderr }));
    child.stdin!.end(input ?? "");
  });

let dir: string;
beforeAll(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-cli-"))));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("explain", () => {
  it("says that nothing was sent, and that the status is only assumed", async () => {
    let hits = 0;
    const server = await listen((_req, res) => (hits++, res.end()));
    const { code, out } = await run(["explain", `${server.url}/pricing`, "-H", "User-Agent: curl/8"]);
    expect({ code, hits }).toEqual({ code: 0, hits: 0 });
    expect(out).toContain("nothing was sent, and status 200 is assumed");
    expect(out).toContain('"hint": "automation"');
    server.close();
  });

  it("--fetch really asks, and uses the real answer", async () => {
    const server = await listen((req, res) => void res.writeHead(404, { "content-type": "text/html" }).end(req.headers["user-agent"]));
    const { out } = await run(["explain", `${server.url}/x`, "--fetch", "--json", "-H", "User-Agent: GPTBot/1.3"]);
    expect(JSON.parse(out).event).toMatchObject({ request: { status: 404, outcome: "error" }, identity: { name: "GPTBot" } });
    server.close();
  });

  it.each([[["explain", "https://a.example", "--nope"], "--nope"], [["explain", "https://a.example", "-H", "broken"], "Not a header"], [["explain"], "Which address"], [["explain", "https://a.example", "--status", "abc"], "Not a status"],
    [["explain", "https://a.example", "--ip", "x"], "Not an address"], [["explain", "https://a.example", "https://b.example"], "One address"], [["explain", "ftp://a.example"], "Not a web address"], [["explain", "mailto:jane@shop.example"], "Not a web address"], [["bogus"], "no command"], [["explain", "--log", "/nope.log"], "No such file"], [["explain", "--har", cli], "Cannot read"],
    [["explain", "https://a.example", "--log", "/nope.log"], "Choose one input"], [["explain", "--har", ""], "Which HAR file"], [["explain", "--log", ""], "Which log file"], [["explain", "https://a.example", "--content-type", ""], "Not a content type"], [["explain", "https://a.example", "--public-host", ""], "Not a public host"], [["explain", "https://a.example", "-X", ""], "Not a method"], [["explain", "--log", "."], "Not a file"], [["explain", "--har", "."], "Cannot read"]])(
    "%j is refused with a reason",
    async (args, reason) => {
      const { code, err } = await run(args);
      expect(code).toBe(2);
      expect(err).toContain(reason);
      expect(err).not.toMatch(/\n\s+at /); // No stack trace.
    },
  );

  it("--fetch errors exit 1 cleanly without a stack trace", async () => {
    const { code, err } = await run(["explain", "http://127.0.0.1:1/", "--fetch"]);
    expect(code).toBe(1);
    expect(err).toContain("Could not fetch");
    expect(err).not.toMatch(/\n\s+at /);
  });

  it("sums up an access log, with addresses checked and terminal codes removed", async () => {
    const line = (ip: string, target: string, ua: string, status = 200) => `${ip} - - [22/Dec/2026:10:00:00 +0000] "GET ${target} HTTP/1.1" ${status} 5 "-" "${ua}"`;
    const log = [line("66.249.66.1", "/a", "Googlebot/2.1"), line("66.249.66.1", "/a", "Googlebot/2.1"), line("9.9.9.9", "/b", "Googlebot/2.1"), line("66.249.66.1", "/c", "GPTBot/1.3"), line("9.9.9.9", "/\x1b[2J", "curl/8"), line("9.9.9.9", "//evil.example/d", "curl/8"), line("9.9.9.9", "/bad", "curl/8", 999), "junk"].join("\n");
    const { code, out } = await run(["explain", "--log", "-"], {}, log);
    expect(code).toBe(0);
    expect(out).toMatch(/Googlebot, verified +2 +\/a/);
    expect(out).toMatch(/Googlebot, claimed +1 +\/b/); // Google does not call its list complete.
    expect(out).toMatch(/GPTBot, claimed +1 +\/c/);
    expect(out).toContain("2 line(s) could not be read");
    expect(out).not.toContain("\x1b");
  });

  it("reads a HAR file", async () => {
    const file = path.join(dir, "a.har");
    const entry = (url: string, mimeType: string, status = 200) => ({ request: { method: "GET", url, headers: [{ name: ":authority", value: "x" }, { name: "User-Agent", value: "curl/8" }] }, response: { status, content: { mimeType } } });
    fs.writeFileSync(file, JSON.stringify({ log: { entries: [entry("https://shop.example/", "text/html"), entry("https://shop.example/a.css", "text/css"), entry("https://shop.example/pending", "text/html", 0), {}] } }));
    const { rows, notes } = JSON.parse((await run(["explain", "--har", file, "--json"])).out);
    expect(rows).toEqual([{ who: "automation", requests: 2, topPath: "/" }, { who: "(not recorded: static_file)", requests: 1, topPath: "/a.css" }]);
    expect(notes).toContain("1 entries could not be read.");
  });
});

describe("output", () => {
  it("a reader that has seen enough ends the command quietly, as in `| head -1`", async () => {
    const file = path.join(dir, "long.log");
    fs.writeFileSync(file, Array.from({ length: 20_000 }, (_, i) => `9.9.9.9 - - [22/Dec/2026:10:00:00 +0000] "GET /${i} HTTP/1.1" 200 5 "-" "Bot${i}/1.0"\n`).join(""));
    const child = spawn(process.execPath, [cli, "explain", "--log", file, "--json"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    child.stdout.once("data", () => child.stdout.destroy());
    await new Promise((r) => child.once("exit", r));
    expect(err).toBe("");
  });
});

describe("doctor", () => {
  it("finds the script below a base path, and follows a redirect to an address with a slash at the end", async () => {
    const { events, sink } = collect();
    const telemetry = agentTelemetry({ siteSecret: SECRET, sink, maxBatchSize: 1 });
    const server = await listen((req, res) => {
      // What Next.js does with `basePath: "/docs"` and `trailingSlash: true`.
      if (/^\/docs\/_a\/(?:e|b\.js)$/.test(req.url!)) return void res.writeHead(308, { location: `${req.url}/` }).end();
      telemetry(req, res, () => void res.setHeader("content-type", "text/html").end('<script defer src="/docs/_a/b.js"></script>'));
    });
    const checks = await examine(new URL(`${server.url}/docs/`), { secret: SECRET });
    expect(Object.fromEntries(checks.map((c) => [c.name, c.status]))).toMatchObject({ "browser script": "ok", "script tag": "ok", "page events": "ok" });
    expect(events.length).toBeGreaterThan(0);
    server.close();
  });

  const PAGE = '<title>x</title><script defer src="/_a/b.js"></script>';
  async function site(opts: NodeAdapterOptions = {}, proxy: { dropsTiming?: true; answer?: http.RequestListener } = {}) {
    const { events, sink } = collect();
    const telemetry = agentTelemetry({ siteSecret: SECRET, sink, maxBatchSize: 1, ...opts });
    const server = await listen((req, res) => {
      if (proxy.answer && req.url!.startsWith("/_a/")) return proxy.answer(req, res);
      if (proxy.dropsTiming) res.appendHeader = (() => res) as never;
      telemetry(req, res, () => void res.setHeader("content-type", "text/html").end(PAGE));
    });
    return { ...server, events };
  }
  const status = (checks: Check[]) => Object.fromEntries(checks.map((c) => [c.name, c.status]));
  const good = { page: "ok", "visit token": "ok", "browser script": "ok", "script tag": "ok", "page events": "ok", "client address": "ok" };

  it("a good setup passes, and the visit leaves no page event behind", async () => {
    const s = await site();
    expect(status(await examine(new URL(s.url), { secret: SECRET }))).toEqual(good);
    await until(() => s.events.length >= 3);
    expect(s.events.filter((e) => e.kind === "page")).toEqual([]);
    s.close();
  });

  it("finds a server that believes forged addresses", async () => {
    const s = await site({ trustProxy: 1 });
    const check = (await examine(new URL(s.url), { secret: SECRET })).at(-1)!;
    expect(check).toMatchObject({ name: "client address", status: "fail" });
    expect(check.fix).toContain("trustProxy");
    s.close();
  });

  it("finds a server that sees only its proxy", async () => {
    const s = await site();
    // The same server under a public name, as it looks through a proxy on the same machine.
    const through: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const res = await rawRequest(s.port, { method: init?.method ?? "GET", path: url.pathname, headers: { ...headers, host: url.host }, body: init?.body as string });
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) out.set(k, String(v));
      return new Response(res.status === 204 ? null : res.body, { status: res.status, headers: out });
    };
    const check = (await examine(new URL("https://shop.example/"), { secret: SECRET, fetcher: through })).at(-1)!;
    expect(check).toMatchObject({ status: "fail", found: "the server sees 127.0.0.1 instead of the visitor" });
    s.close();
  });

  it("names what is missing", async () => {
    const plain = await listen((_req, res) => void res.setHeader("content-type", "text/html").end("<p>no script</p>"));
    const checks = await examine(new URL(plain.url));
    expect(status(checks)).toEqual({ page: "ok", "visit token": "warn", "browser script": "fail", "script tag": "warn", "page events": "fail", "client address": "skip" });
    for (const c of checks) if (c.status === "warn" || c.status === "fail") expect(c.fix).toBeTruthy();
    plain.close();

    const stripped = await site({}, { dropsTiming: true });
    expect(status(await examine(new URL(stripped.url)))).toMatchObject({ "visit token": "warn", "browser script": "ok" });
    stripped.close();

    const blocked = await site({}, { answer: (req, res) => void res.writeHead(req.method === "POST" ? 403 : 404).end() });
    const [, , script, , events] = await examine(new URL(blocked.url));
    expect(script!.fix).toContain("matcher");
    expect(events!.fix).toContain("CSRF");
    blocked.close();

    expect(await examine(new URL("http://127.0.0.1:1/"))).toMatchObject([{ name: "page", status: "fail" }]);

    // Weak secret warning & missing visitor address check.
    const clean = await site();
    expect((await examine(new URL(clean.url), { secret: "short" })).at(-1)).toMatchObject({ name: "client address", status: "warn", found: expect.stringContaining("shorter than") });
    clean.close();

    const sNoIp = await site({}, {});
    const noIpFetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/_a/b.js" || url.pathname === "/_a/e") return fetch(`http://127.0.0.1:${sNoIp.port}${url.pathname}`, init);
      const token = (await import("../src/token")).mintVisitToken(SECRET, { edgeKind: "browser" }, { host: url.host, path: url.pathname, clientIp: undefined, userAgent: String((init?.headers as Record<string, string>)["user-agent"] ?? "") });
      return new Response('<script defer src="/_a/b.js"></script>', { status: 200, headers: { "content-type": "text/html", "server-timing": (await token).serverTiming } });
    };
    const noIpCheck = (await examine(new URL("https://shop.example/"), { secret: SECRET, fetcher: noIpFetcher })).at(-1)!;
    expect(noIpCheck).toMatchObject({ name: "client address", status: "fail", found: "the server does not know the visitor's address" });
    sNoIp.close();
  });

  it("exits with 1 when something is broken, and can send a test event", async () => {
    const s = await site();
    let body = "";
    const ingest = await listen((req, res) => req.on("data", (d) => (body += d)).on("end", () => res.end("{}")));
    const env = { WEELKIT_SITE_SECRET: SECRET, WEELKIT_INGEST_KEY: "k" };
    const ok = await run(["doctor", s.url, "--send-test"], { ...env, WEELKIT_ENDPOINT: ingest.url });
    expect(ok.code, ok.out + ok.err).toBe(0);
    expect(JSON.parse(body).events[0]).toMatchObject({ env: "development", request: { path: "/agent-telemetry-doctor" } });
    const bad = await run(["doctor", s.url, "--send-test", "--json"], { ...env, WEELKIT_ENDPOINT: "http://127.0.0.1:1/" });
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false });
    expect(ok.out + bad.out).not.toContain(SECRET);
    s.close();
    ingest.close();
  });
});

describe("inspect", () => {
  it("explains every reason that a label can have", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../src/labels.ts"), "utf8");
    const reasons = [.../type LabelReason =([\s\S]*?);/.exec(source)![1]!.matchAll(/^ {2}\| "(\w+)"/gm)].map((m) => m[1]!);
    expect(reasons.length).toBeGreaterThan(20);
    const html = inspectorPage({ nonce: "n", visitors: {}, origin: "http://127.0.0.1:1" });
    for (const reason of reasons) expect(html, reason).toMatch(new RegExp(`\\b${reason}:"[^"]{10,}"`));
    for (const code of ["asks_for_markdown", "ua_unknown_product", "platform_low_bot_score", "ua_claimed_no_snapshot"]) {
      expect(html, code).toContain(`${code}:`);
    }
    expect(html).toContain('u.label.confidence==="weak"?"claimed":u.label.confidence');
  });

  it("answers only this computer's own page", async () => {
    const i = await startInspector({ port: 0 });
    const port = Number(new URL(i.url).port);
    const own = { host: new URL(i.url).host };
    const page = await rawRequest(port, { headers: own });
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    expect((await rawRequest(port, { headers: { host: `evil.example:${port}` }, path: "/events" })).status).toBe(421);
    expect((await rawRequest(port, { method: "POST", path: "/replay?as=curl", headers: { ...own, origin: "https://evil.example" } })).status).toBe(403);
    expect((await rawRequest(port, { method: "POST", path: "/replay?as=constructor", headers: own })).status).toBe(400);
    expect((await rawRequest(port, { method: "POST", path: "/ingest", headers: own, body: "{}" })).status).toBe(400);
    await i.close();
  });

  it("survives an address that is none, which any website can send here", async () => {
    const i = await startInspector({ port: 0 });
    const port = Number(new URL(i.url).port);
    for (const target of ["//", "//x:99999", "//["]) expect((await rawRequest(port, { path: target, headers: { host: new URL(i.url).host } })).status, target).toBe(400);
    expect((await rawRequest(port, { headers: { host: new URL(i.url).host } })).status).toBe(200);
    await i.close();
  });

  it("refuses a target elsewhere, invalid ports, and a port in use, and stops on Ctrl+C", async () => {
    expect((await run(["inspect", "--target", "https://shop.example"])).err).toContain("must be on this computer");
    expect(await run(["inspect", "--port", "abc"])).toMatchObject({ code: 2, err: expect.stringContaining("Not a port") });
    const i = await startInspector({ port: 0 });
    expect(await run(["inspect", "--port", new URL(i.url).port])).toMatchObject({ code: 2, err: expect.stringContaining("in use") });
    await i.close();
    const child = spawn(process.execPath, [cli, "inspect", "--port", "0"]);
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGINT");
    expect(await new Promise((r) => child.once("exit", r))).toBe(0);
  });

  it("in a real browser: buttons, reasons, the demo shop, and an app of your own", async (ctx) => {
    const browser: Browser | null = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" })).catch(() => null);
    if (!browser) return ctx.skip();
    const i = await startInspector({ port: 0 });
    try {
      const tab = await browser.newPage({ viewport: { width: 1200, height: 760 } });
      const errors: string[] = [];
      tab.on("pageerror", (e) => errors.push(e.message)).on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await tab.goto(i.url);
      for (const [button, label] of [["GPTBot from its own address", "GPTBot, verified"], ["Somebody pretending to be DuckDuckBot", "automation"], ["Claude Code, without proof", "claimed"], ["Agent with a signature", "DemoAgent, verified"], ["Chrome headers, no page event", "waiting for the page"]]) {
        await tab.getByRole("button", { name: button!, exact: true }).click();
        await tab.locator("#list li", { hasText: label! }).first().waitFor({ timeout: 5000 });
      }
      await tab.locator("#list li button", { hasText: /automation$/ }).first().click();
      expect(await tab.locator("#detail").innerText()).toContain("the operator's complete list does not have its address");
      if (process.env.SCREENSHOT) await tab.screenshot({ path: process.env.SCREENSHOT });

      const shop = await browser.newPage();
      await shop.goto(`${i.url}/shop`);
      await shop.getByRole("button").click();
      await shop.goto("about:blank");
      await tab.locator("#list li", { hasText: "page /shop" }).first().waitFor({ timeout: 5000 });

      // Markup in a visitor's data stays text.
      const event = JSON.parse(await new Promise<string>((resolve) => {
        const telemetry = agentTelemetry({ maxBatchSize: 1, sink: ndjsonSink({ write: resolve }) });
        void listen((req, res) => telemetry(req, res, () => void res.setHeader("content-type", "text/html").end("x"))).then(async (s) => (await rawRequest(s.port, { path: "/own-app", headers: { host: "own.example", "user-agent": "curl/8 <img src=x onerror=alert(1)>" } }), s.close()));
      }));
      const post = await rawRequest(Number(new URL(i.url).port), { method: "POST", path: "/ingest", headers: { host: new URL(i.url).host }, body: JSON.stringify({ v: 3, events: [event] }) });
      expect(JSON.parse(post.body)).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
      const own = tab.locator("#list li button", { hasText: "/own-app" });
      await own.click();
      expect(await tab.locator("#detail").innerText()).toContain("<img src=x onerror=alert(1)>");
      expect(await tab.locator("img").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await i.close();
    }
  }, 30_000);
});
