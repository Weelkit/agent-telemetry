/** Getting events out. */

import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry } from "../src/adapters/node";
import { resetWarnings } from "../src/detached";
import type { ObserverOptions, TelemetryEvent } from "../src/index";
import { Courier, consoleSink, createObserver, webhookSink, weelkitSink, DeliveryError, EventBatcher } from "./helpers/internal";
import { post } from "../src/delivery";
import { page } from "./helpers/events";
import { collect, listen, NAVIGATION, SECRET, snapshot } from "./helpers/http";

const event = (n = 0) => ({ v: 3, kind: "request", eventId: `event-${n}`, env: "production" }) as unknown as TelemetryEvent;
const request = { method: "GET", url: "https://shop.example/", headers: new Headers(NAVIGATION) };
const platform = { platform: "node" as const, clientIp: "203.0.113.9" };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;
const warnings = () => warn.mock.calls.map(([m]: unknown[]) => String(m));
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetWarnings();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});

/** A receiver that gives the listed answers in turn, then 200. */
function receiver(...answers: Array<number | Error | [number, Record<string, string>]>) {
  const bodies: Array<{ v: number; events: TelemetryEvent[] }> = [];
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init!.body)));
    const a = answers.shift() ?? 200;
    if (a instanceof Error) throw a;
    const [status, headers] = Array.isArray(a) ? a : [a, {}];
    return new Response(null, { status, headers });
  });
  return { bodies, fetcher, sink: weelkitSink({ endpoint: "https://in.example", ingestKey: "k", fetcher: fetcher as unknown as typeof fetch }) };
}

describe("a failed delivery does not look like a success", () => {
  it.each([400, 404, 413, 422])("%i is dropped at once, counted and reported", async (status) => {
    const r = receiver(status);
    const courier = new Courier(r.sink, { maxRetries: 3, backoffMs: 1 });
    expect(await courier.send([event(1), event(2)])).toBe(false);
    expect(r.fetcher).toHaveBeenCalledTimes(1); // Sending the same bad batch again would fail forever.
    expect(courier).toMatchObject({ delivered: 0, dropped: 2 });
    expect(warnings()).toEqual([expect.stringContaining(`2 event(s) not delivered: HTTP ${status}`)]);
  });

  it.each([408, 429, 500, 502, 503, new TypeError("fetch failed")])("%s is tried again with the same event ids", async (failure) => {
    const r = receiver(failure as number, failure as number);
    const courier = new Courier(r.sink, { maxRetries: 3, backoffMs: 1 });
    expect(await courier.send([event(1)])).toBe(true);
    expect(r.bodies.map((b) => b.events[0]!.eventId)).toEqual(["event-1", "event-1", "event-1"]);
    expect(courier).toMatchObject({ delivered: 1, dropped: 0 });
    expect(warnings()).toEqual([]);
  });

  it("gives up after its last try", async () => {
    const r = receiver(500, 500, 500, 500, 500);
    const courier = new Courier(r.sink, { maxRetries: 2, backoffMs: 1 });
    expect(await courier.send([event()])).toBe(false);
    expect(r.fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403])("%i pauses for five minutes and names the likely cause", async (status) => {
    let now = 0;
    const r = receiver(status);
    const courier = new Courier(r.sink, { maxRetries: 3, now: () => now });
    for (let i = 0; i < 5; i++) await courier.send([event(i)]);
    expect(r.fetcher).toHaveBeenCalledTimes(1);
    expect(courier.dropped).toBe(5);
    expect(warnings()).toEqual([expect.stringContaining("Check the ingest key")]);
    now = 5 * 60_000 + 1;
    expect(await courier.send([event(9)])).toBe(true);
  });

  it("waits as long as Retry-After asks, and gives up when a Worker would not live that long", async () => {
    const r = receiver([429, { "retry-after": "1" }]);
    const start = performance.now();
    expect(await new Courier(r.sink, { maxRetries: 1, backoffMs: 1 }).send([event()])).toBe(true);
    expect(performance.now() - start).toBeGreaterThanOrEqual(990);
    const slow = receiver([429, { "retry-after": "120" }]);
    expect(await new Courier(slow.sink, { maxRetries: 2, maxPauseMs: 5000 }).send([event()])).toBe(false);
    expect(slow.fetcher).toHaveBeenCalledTimes(1);

    // Retry-After > maxPauseMs still counts toward pauseAfter circuit breaker.
    let now = 0;
    const tripped = receiver([429, { "retry-after": "120" }], [429, { "retry-after": "120" }], 200);
    const circuit = new Courier(tripped.sink, { maxRetries: 2, maxPauseMs: 5000, pauseAfter: 2, now: () => now });
    expect(await circuit.send([event(1)])).toBe(false);
    expect(await circuit.send([event(2)])).toBe(false);
    expect(await circuit.send([event(3)])).toBe(false);
    expect(tripped.fetcher).toHaveBeenCalledTimes(2); // 3rd send short-circuited while paused.
    now = 31_000;
    expect(await circuit.send([event(4)])).toBe(true);
  });

  it("post caps oversized 2xx response bodies instead of buffering unboundedly", async () => {
    const cancel = vi.fn(async () => {});
    const oversized = { ok: true, status: 200, headers: new Headers({ "content-length": "100000" }), body: { cancel } } as unknown as Response;
    expect(await post("{}", "application/json", { url: "https://in.example", fetcher: async () => oversized })).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
  });

  it("reports a broken destination at most once a minute", async () => {
    let now = 0;
    const r = receiver(...Array<number>(200).fill(400));
    const courier = new Courier(r.sink, { maxRetries: 0, now: () => now });
    for (let i = 0; i < 100; i++) await courier.send([event(i)]);
    expect(warnings()).toHaveLength(1);
    now = 60_000;
    await courier.send([event()]);
    expect(warnings()[1]).toContain("100 event(s) not delivered");
  });

  it("does not follow a redirect with the ingest key", async () => {
    let followed = false;
    const other = await listen((_req, res) => ((followed = true), res.end()));
    const first = await listen((_req, res) => res.writeHead(307, { location: other.url }).end());
    await expect(weelkitSink({ endpoint: first.url, ingestKey: "k" }).send([event()])).rejects.toBeInstanceOf(DeliveryError);
    expect(followed).toBe(false);
    first.close();
    other.close();
  });

  it("says so when the receiver accepts a batch but refuses single events", async () => {
    const fetcher = (async () => Response.json({ accepted: 1, duplicates: 0, rejected: [{ index: 1, code: "unknown_site" }] })) as unknown as typeof fetch;
    await webhookSink({ url: "https://in.example", fetcher }).send([event(1), event(2)]);
    expect(warnings()).toEqual([expect.stringContaining("unknown_site")]);
  });

  it("a signed webhook can be checked by its receiver", async () => {
    let seen: { signature: string; body: string } | undefined;
    const fetcher = (async (_u: unknown, init: RequestInit) => {
      seen = { signature: (init.headers as Record<string, string>)["x-telemetry-signature"]!, body: String(init.body) };
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await webhookSink({ url: "https://in.example", secret: "s3cret", fetcher }).send([event()]);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(seen!.signature)!;
    expect(createHmac("sha256", "s3cret").update(`${t}.${seen!.body}`).digest("hex")).toBe(v1);
  });
});

describe("the batch queue", () => {
  it("sends one batch at a time and flush() sends everything", async () => {
    let active = 0;
    let most = 0;
    const got: string[] = [];
    const batcher = new EventBatcher({ async send(b) { most = Math.max(most, ++active); await tick(1); got.push(...b.map((e) => e.eventId)); active--; } }, { maxBatchSize: 10 });
    for (let i = 0; i < 95; i++) batcher.add(event(i));
    await batcher.flush();
    expect(most).toBe(1);
    expect(got).toEqual(Array.from({ length: 95 }, (_, i) => `event-${i}`));
    expect(batcher.stats).toEqual({ queued: 0, delivered: 95, dropped: 0 });
    await batcher.shutdown();
  });

  it("drops the oldest events when the sink cannot keep up, and counts them", async () => {
    const got: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const batcher = new EventBatcher({ async send(b) { await gate; got.push(...b.map((e) => e.eventId)); } }, { maxBatchSize: 2, maxQueueSize: 4 });
    for (let i = 0; i < 10; i++) batcher.add(event(i));
    expect(batcher.stats.queued).toBeLessThanOrEqual(4);
    open();
    await batcher.flush();
    expect(got).toEqual(["event-0", "event-1", "event-6", "event-7", "event-8", "event-9"]);
    expect(batcher.stats.dropped).toBe(4);
    await batcher.shutdown();
  });

  it("a sink that never answers cannot hold the queue or the process", async () => {
    const never = { send: () => new Promise<void>(() => {}) };
    const courier = new Courier(never, { maxRetries: 0, timeoutMs: 20 });
    expect(await courier.send([event()])).toBe(false);
    const batcher = new EventBatcher(never, { maxBatchSize: 1 });
    batcher.add(event(1));
    batcher.add(event(2));
    const start = performance.now();
    await batcher.shutdown(100);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(batcher.stats.queued).toBe(0);
  });

  it("a sink that throws at once is a failed delivery, not a crash", async () => {
    const courier = new Courier({ send: () => { throw new Error("broken sink"); } }, { maxRetries: 1 });
    expect(await courier.send([event()])).toBe(false);
    expect(warnings()[0]).toContain("broken sink");
  });

  it("can be reused after shutdown() aborts an in-flight flush without staying permanently aborted", async () => {
    let calls = 0;
    const batcher = new EventBatcher(
      {
        async send() {
          calls++;
          if (calls === 1) await tick(50);
          if (calls === 2) throw new DeliveryError("retry", { retryable: true });
        },
      },
      { maxBatchSize: 1, backoffMs: 1 },
    );
    batcher.add(event(1));
    await batcher.shutdown(20); // hurry fires at 10ms, aborting stop; deadline fires at 20ms while send #1 is still running.
    batcher.add(event(2)); // queued while drain() is still finishing send #1, so drain() loops with the reset signal.
    await batcher.flush();
    await tick(60);
    await batcher.flush();
    expect(batcher.stats).toEqual({ queued: 0, delivered: 2, dropped: 0 });
    await batcher.shutdown();
  });
});

describe("a deploy loses nothing", () => {
  it("shutdown waits for the batch in flight and sends the rest", async () => {
    const got: string[] = [];
    const batcher = new EventBatcher({ async send(b) { await tick(30); got.push(...b.map((e) => e.eventId)); } }, { maxBatchSize: 50 });
    for (let i = 0; i < 120; i++) batcher.add(event(i));
    await batcher.shutdown();
    expect(got).toHaveLength(120);
  });

  it("creating many observers adds at most one listener to the process", () => {
    const before = process.listenerCount("beforeExit");
    for (let i = 0; i < 50; i++) createObserver({ sink: { async send() {} } }).record(event(i));
    expect(process.listenerCount("beforeExit") - before).toBeLessThanOrEqual(1);
  });

  it("a script that simply ends still delivers its events", async () => {
    let received = 0;
    const store = await listen((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => ((received += JSON.parse(body).events.length), res.end()));
    });
    const code = `import { createObserver } from ${JSON.stringify(path.resolve(__dirname, "../dist/index.js"))};
      const o = createObserver({ endpoint: ${JSON.stringify(store.url)}, ingestKey: "k", env: "production" });
      for (let i = 0; i < 3; i++) o.record(await o.observe({ request: { method: "GET", url: "https://a.example/", headers: new Headers() }, status: 200, contentType: "text/html", platform: { platform: "generic" } }));`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" });
    expect(await new Promise((r) => child.on("exit", r))).toBe(0);
    expect(received).toBe(3);
    store.close();
  });

  /** A real server process that gets a signal while events are waiting. */
  async function stopServer(signal: NodeJS.Signals, mode: string) {
    let received = 0;
    const store = await listen((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => setTimeout(() => ((received += JSON.parse(body).events.length), res.end()), 50));
    });
    const child = spawn(process.execPath, [path.resolve(__dirname, "fixtures/shutdown.mjs"), store.url, mode], { stdio: ["ignore", "pipe", "inherit"] });
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((r) => child.on("exit", (code, sig) => r([code, sig])));
    const port = Number(await new Promise<string>((r) => child.stdout.once("data", (d) => r(String(d)))));
    await Promise.all(Array.from({ length: 120 }, () => fetch(`http://127.0.0.1:${port}/`).then((r) => r.text())));
    child.kill(signal);
    const result = await exit;
    store.close();
    return { received, exit: result };
  }

  it("handleSignals sends all 120 events, then the process stops as usual", async () => {
    expect(await stopServer("SIGTERM", "signals")).toEqual({ received: 120, exit: [null, "SIGTERM"] });
  });

  it("a sink that never answers does not keep a finished program alive", () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    void new Courier({ send: () => new Promise(() => {}) }, { maxRetries: 0 }).send([event()]);
    expect(timers()).toBe(before);
  });

  it("an app with its own shutdown stays in charge", async () => {
    expect(await stopServer("SIGTERM", "own")).toEqual({ received: 120, exit: [7, null] });
  });
});

describe("settings are found, and nothing is discarded in silence", () => {
  const see = async (opts: ObserverOptions, env?: unknown, url = request.url, clientIp = platform.clientIp) => {
    const obs = createObserver(opts, env);
    const ev = (await obs.observe({ request: { ...request, url }, status: 200, contentType: "text/html", platform: { ...platform, clientIp } }))!;
    for (let i = 0; i < 3; i++) obs.record(ev);
    await obs.shutdown();
    return { obs, ev };
  };

  it("without a destination, says once in production how to add one", async () => {
    await see({ env: "production", siteSecret: SECRET });
    expect(warnings()).toEqual([expect.stringMatching(/sent nowhere.*WEELKIT_ENDPOINT/)]);
    expect(log).not.toHaveBeenCalled();
  });

  it("without a site secret, says once in production what is lost and how to get it", async () => {
    const { obs } = await see({ env: "production", sink: collect().sink });
    await obs.observePage({ body: snapshot(), request: { ...request, method: "POST" }, platform });
    await see({ env: "production", sink: collect().sink });
    expect(warnings()).toEqual([expect.stringMatching(/WEELKIT_SITE_SECRET is not set.*page views.*requests.*visitorKey.*openssl rand -hex 32/)]);
  });

  it("the page event alone is enough to say so, as on a site of static files", async () => {
    const obs = createObserver({ env: "production", sink: collect().sink });
    const ev = await obs.observePage({ body: snapshot({ r: "https://chatgpt.com" }), request: { ...request, method: "POST" }, platform });
    expect(ev).toMatchObject({ page: { path: "/pricing" }, referral: { source: "chatgpt" }, binding: { status: "absent" } });
    expect(warnings()).toEqual([expect.stringContaining("WEELKIT_SITE_SECRET is not set")]);
  });

  it("nothing is said about it in development, with a secret, or without the browser script", async () => {
    await see({ env: "development", sink: collect().sink });
    await see({ env: "production", sink: collect().sink, siteSecret: SECRET });
    await see({ env: "production", sink: collect().sink, beacon: false });
    expect(warnings()).toEqual([]);
    await see({ env: "production", sink: collect().sink, siteSecret: "short" }); // This has a message of its own.
    expect(warnings()).toEqual([expect.stringContaining("could be guessed")]);
  });

  it("without a destination, prints events in development", async () => {
    vi.stubEnv("NODE_ENV", "");
    const { ev } = await see({}, undefined, "http://localhost:3000/", "127.0.0.1");
    expect(ev.env).toBe("development");
    expect(log).toHaveBeenCalledTimes(3);
    expect(warnings()).toEqual([]);
  });

  it("debug prints even when events also go elsewhere", async () => {
    const { events, sink } = collect();
    await see({ debug: true, env: "production", sink });
    expect(log).toHaveBeenCalledTimes(3);
    expect(events).toHaveLength(3);
  });

  it("looks up each setting in the platform's variables first, then in process.env", async () => {
    vi.stubEnv("WEELKIT_SITE", "from-process.example");
    vi.stubEnv("WEELKIT_SITE_SECRET", SECRET);
    const env = { WEELKIT_SITE: "from-platform.example", WEELKIT_SITE_SECRET: "", ASSETS: {}, WEELKIT_DEBUG: { not: "a string" } };
    const { options } = createObserver({}, env);
    expect(options).toMatchObject({ site: "from-platform.example", siteSecret: SECRET, debug: false, publicHosts: ["from-platform.example"] });
    expect(createObserver({ site: "from-code.example" }, env).options.site).toBe("from-code.example");
  });

  it("knows production, preview and development", () => {
    for (const [vars, env] of [
      [{ VERCEL_ENV: "preview", NODE_ENV: "production" }, "preview"],
      [{ WEELKIT_ENV: "preview" }, "preview"],
      [{ NODE_ENV: "production" }, "production"],
      [{ NODE_ENV: "development" }, "development"],
    ] as const) expect(createObserver({ sink: collect().sink }, vars).options.env).toBe(env);
  });

  it("an endpoint without a key is reported", () => {
    createObserver({ endpoint: "https://in.example" });
    expect(warnings()[0]).toContain("WEELKIT_INGEST_KEY is missing");
  });

  it("several sinks are independent", async () => {
    const good = collect();
    await see({ env: "production", sink: [{ send: async () => { throw new Error("down"); } }, good.sink] });
    expect(good.events).toHaveLength(3);
  });

  it("the console line names who, what and why", async () => {
    const lines: string[] = [];
    const { ev } = await see({ sink: collect().sink });
    await consoleSink((l) => lines.push(l)).send([{ ...ev, referral: { source: "chatgpt", via: "utm" } }, page(1, { referral: { source: "claude", via: "utm" } }), page(2, { identity: { name: "Googlebot", class: "search_crawler", status: "verified", verifiable: true, edgeCheck: { method: "ip_snapshot", result: "match" } } })]);
    expect(lines[0]).toMatch(/GET \/ 200 browser_pending from=chatgpt \[fm_navigate:strong/);
    expect(lines[1]).toMatch(/page \/pricing load from=claude visible=0ms/);
    expect(lines[2]).toMatch(/page \/pricing load verified:Googlebot visible=0ms/);
  });
});

describe("where a host may stop the process after a response", () => {
  const HOSTS: Array<[string, string]> = [["AWS Lambda", "AWS_LAMBDA_FUNCTION_NAME"], ["Cloud Run", "K_SERVICE"], ["Netlify", "NETLIFY"], ["Vercel", "VERCEL"]];

  it.each(HOSTS)("%s: each event is sent at once, and one line says how to lose none", async (host, variable) => {
    vi.stubEnv(variable, variable === "VERCEL" ? "1" : "shop");
    const { events, sink } = collect();
    const obs = createObserver({ sink, siteSecret: SECRET, flushIntervalMs: 60_000 });
    obs.record(event(1));
    await tick(5);
    expect(events).toHaveLength(1);
    obs.record(event(2));
    await tick(5);
    expect(events).toHaveLength(2);
    expect(warnings()).toEqual([expect.stringMatching(new RegExp(`${host}.*flush\\(\\)`))]);
  });

  it("flush() before the function returns sends everything, though the host stops right after", async () => {
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "shop");
    const { events, sink } = collect();
    const slow = { send: async (batch: TelemetryEvent[]) => (await tick(20), sink.send(batch)) };
    const telemetry = agentTelemetry({ sink: slow, siteSecret: SECRET });
    const site = await listen((req, res) => telemetry(req, res, () => res.setHeader("content-type", "text/html").end("<p>")));
    await fetch(site.url);
    await telemetry.flush(); // From here on, nothing would run any more.
    expect(events).toHaveLength(1);
    site.close();
  });

  it("nothing changes with waitUntil, or on a server that keeps running", async () => {
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "shop");
    const { events, sink } = collect();
    const pending: Array<Promise<unknown>> = [];
    createObserver({ sink, siteSecret: SECRET }).record(event(1), (p) => pending.push(p));
    await Promise.all(pending);
    expect(events).toHaveLength(1);
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    const obs = createObserver({ sink, siteSecret: SECRET, flushIntervalMs: 60_000 });
    obs.record(event(2));
    await tick(5);
    expect(events).toHaveLength(1);
    expect(warnings()).toEqual([]);
    await obs.shutdown();
  });
});

describe("with waitUntil, events are sent at once", () => {
  it("and the platform is told to wait for the delivery", async () => {
    const { events, sink } = collect();
    const obs = createObserver({ sink });
    const pending: Array<Promise<unknown>> = [];
    obs.record(event(), (p) => pending.push(p));
    expect(pending).toHaveLength(1);
    await pending[0];
    expect(events).toHaveLength(1);
  });
});
