/** Whole visits, from the request to the words in a report. */

import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry, type NodeAdapterOptions } from "../src/adapters/node";
import { resetWarnings } from "../src/detached";
import { describeVisitor, labelEvents, type LabelUpdate } from "../src/labels";
import { DEFAULT_IP_SNAPSHOT, defaultKeyStore } from "./helpers/internal";
import { CHROME_UA, collect, listen, NAVIGATION, rawRequest, SECRET, snapshot } from "./helpers/http";
import { directory, makeKey, sign } from "./helpers/sign";

const HOST = "shop.example";
const NOW = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) + 60_000;
const GOOGLEBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/143.0.0.0 Safari/537.36";
const GOOGLE_IP = DEFAULT_IP_SNAPSHOT.feeds["google-common"]!.cidrs.find((c) => !c.includes(":"))!.split("/")[0]!;
const SOMEBODY = "198.51.100.7";
const VISITOR = "203.0.113.9";

const closing: Array<() => void> = [];
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetWarnings();
  defaultKeyStore.clear();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  for (const close of closing.splice(0)) close();
  warn.mockRestore();
});

type Handler = (telemetry: ReturnType<typeof agentTelemetry>) => http.RequestListener;
const everyRequest: Handler = (telemetry) => (req, res) => telemetry(req, res, () => res.setHeader("content-type", "text/html").end("<h1>Prices</h1>"));

/** A site behind a proxy that, like a CDN, keeps each page with its headers and tells the server who asked. */
async function start(options: NodeAdapterOptions = {}, handler = everyRequest) {
  const { events, sink } = collect();
  const telemetry = agentTelemetry({ siteSecret: SECRET, publicHosts: [HOST], trustProxy: 1, maxBatchSize: 1, nowMs: () => NOW, sink, ...options });
  const origin = await listen(handler(telemetry));
  closing.push(origin.close);
  const kept = new Map<string, Awaited<ReturnType<typeof rawRequest>>>();
  /** What `address` gets for this request. */
  const ask = async (address: string, headers: Record<string, string>, over: { method?: string; path?: string; body?: string } = {}) => {
    const { method = "GET", path = "/pricing" } = over;
    const copy = method === "GET" ? kept.get(path) : undefined;
    if (copy) return copy;
    const answer = await rawRequest(origin.port, { method, path, body: over.body, headers: { host: HOST, "x-forwarded-for": address, ...headers } });
    if (method === "GET") kept.set(path, answer);
    return answer;
  };
  const tokenOf = (answer: { headers: http.IncomingHttpHeaders }) => /wk;desc="([^"]+)"/.exec(String(answer.headers["server-timing"] ?? ""))?.[1];
  /** Runs the browser script's part: takes the token that came with the page and reports the view. */
  const run = async (address: string, headers: Record<string, string>, over: Record<string, unknown> = {}) => {
    const t = tokenOf(await ask(address, headers));
    const own = { origin: `https://${HOST}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    expect((await ask(address, { ...headers, ...own }, { method: "POST", path: "/_a/e", body: snapshot({ t, ...over }) })).status).toBe(204);
  };
  const labels = async () => {
    await telemetry.flush();
    return labelEvents(events);
  };
  return { events, ask, run, labels, forget: () => kept.clear() };
}
const words = (updates: LabelUpdate[], kind: LabelUpdate["kind"]) => updates.filter((u) => u.kind === kind).map((u) => describeVisitor(u).summary);

describe("a page that a cache repeats", () => {
  it("a visitor from ChatGPT is just that, whoever had the page put into the cache", async () => {
    for (const first of [{ "user-agent": "curl/8.14.1" }, { "user-agent": "GPTBot/1.3" }, NAVIGATION]) {
      const site = await start();
      await site.ask(SOMEBODY, first);
      await site.run(VISITOR, NAVIGATION, { r: "https://chatgpt.com", u: "chatgpt.com" });
      const labels = await site.labels();
      const view = labels.find((l) => l.kind === "page")!;
      expect(describeVisitor(view), first["user-agent"]).toEqual({ kind: "browser_with_input", confidence: "moderate", referral: { source: "chatgpt", via: "referrer" }, summary: "Browser with input, from chatgpt" });
      expect(view.label).toMatchObject({ series: "headline", reasons: ["input", "client_changed"] });
      // Nothing about this visitor is said of whoever asked for the page first.
      const request = labels.find((l) => l.kind === "request")!;
      expect(request.referral).toBeUndefined();
      expect(request.label.label).not.toMatch(/^browser/);
    }
  });

  it("Googlebot is named and is nobody's browser visit", async () => {
    const site = await start();
    await site.ask(SOMEBODY, NAVIGATION);
    await site.run(GOOGLE_IP, { "user-agent": GOOGLEBOT }, { li: 0, vis: 3000 });
    await site.run(VISITOR, NAVIGATION, { n: "instance0002" });
    expect(words(await site.labels(), "page")).toEqual(["Other bot: Googlebot by google, verified", "Browser with input"]);
  });
});

describe("a site of finished files, where the server sees only the script and its reports", () => {
  const files: Handler = (telemetry) => (req, res) => (req.url!.startsWith("/_a/") ? telemetry(req, res, () => res.writeHead(404).end()) : void res.setHeader("content-type", "text/html").end("<h1>Prices</h1>"));

  it("page views arrive with their source, and are kept apart because nothing proves them", async () => {
    const site = await start({}, files);
    await site.run(VISITOR, NAVIGATION, { u: "chatgpt.com" });
    const [view, ...others] = await site.labels();
    expect(others).toEqual([]);
    expect(view!.label).toMatchObject({ label: "browser_interactive", confidence: "weak", series: "unbound", reasons: ["input", "no_token"] });
    expect(describeVisitor(view!).summary).toBe("Browser with input, from chatgpt");
    // Whoever says so is still known.
    await site.run(GOOGLE_IP, { "user-agent": GOOGLEBOT }, { n: "instance0002" });
    expect(words(await site.labels(), "page")).toContain("Other bot: Googlebot by google, verified");
  });

  it("a missing secret is named, once", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const site = await start({ siteSecret: undefined }, files);
    for (const n of ["instance0001", "instance0002"]) await site.run(VISITOR, NAVIGATION, { n });
    expect((await site.labels()).map((l) => l.event.kind === "page" && l.event.binding.status)).toEqual(["absent", "absent"]);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("WEELKIT_SITE_SECRET"))).toHaveLength(1);
    vi.unstubAllEnvs();
  });
});

describe("an agent that drives a browser in the cloud", () => {
  const drive = async (signed: boolean, over: Record<string, unknown> = {}) => {
    const key = await makeKey();
    const site = await start({ fetchKeyDirectory: async () => directory([key.jwk]) });
    const agent = '"https://www.hyperbrowser.ai"';
    const headers = async (method: string, path: string) => (signed ? Object.fromEntries(await sign({ key, agent, method, url: `https://${HOST}${path}`, nowSec: Math.floor(NOW / 1000) })) : {});
    const page = await site.ask(VISITOR, { ...NAVIGATION, ...(await headers("GET", "/pricing")) });
    const t = /wk;desc="([^"]+)"/.exec(String(page.headers["server-timing"]))![1];
    await site.ask(VISITOR, { ...NAVIGATION, "sec-fetch-site": "same-origin", origin: `https://${HOST}`, ...(await headers("POST", "/_a/e")) }, { method: "POST", path: "/_a/e", body: snapshot({ t, ...over }) });
    const labels = await site.labels();
    return [...words(labels, "request"), ...words(labels, "page")];
  };

  it("is named when it signs", async () => {
    expect(await drive(true)).toEqual(Array(2).fill("AI agent: Hyperbrowser by hyperbrowser, verified"));
  });

  it("is an automated browser without a name when it does not sign and says webdriver", async () => {
    expect(await drive(false, { at: 1 })).toEqual(Array(2).fill("Automated browser or program, vendor unknown"));
  });

  it("looks like any browser when it does neither. This is a limit and not a mistake", async () => {
    expect(await drive(false)).toEqual(Array(2).fill("Browser with input"));
  });
});

it("a visitor whose browser is Chrome is never called a person", async () => {
  const site = await start();
  await site.run(VISITOR, { ...NAVIGATION, "user-agent": CHROME_UA });
  expect(JSON.stringify((await site.labels()).map(describeVisitor))).not.toMatch(/human|person/i);
});
