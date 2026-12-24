/** Facts from a CDN in front of the server. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { agentTelemetry, pinnedCertificate, type NodeAdapterOptions } from "../src/adapters/node";
import { agentTelemetry as astro } from "../src/adapters/astro";
import { cloudfrontHeaderFacts } from "../src/edge";
import { cleanVerdict } from "../src/edge-trust";
import { resetWarnings } from "../src/detached";
import { attestRequest, cloudflareVerdict, signEdgeVerdict, type EdgeTrust, type EdgeVerdict, type RequestEvent } from "./helpers/internal";
import { collect, listen, NAVIGATION, rawRequest, SECRET, snapshot } from "./helpers/http";
import { problems } from "./helpers/schema";
import { until } from "./helpers/victim";

const OTHER = "ffffffffffffffffffffffffffffffff";
const CLIENT = "203.0.113.50";
const verdict: EdgeVerdict = {
  platform: "cloudflare", channel: "in_process", clientIp: CLIENT, country: "DE", asn: 3320,
  bot: { status: "verified", via: "ip_or_dns", name: "Googlebot", category: "Search Engine Crawler" },
};
const GOOGLEBOT = { "user-agent": "Googlebot/2.1" };
const attested: EdgeTrust = { mode: "attested", secrets: [SECRET] };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  resetWarnings();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

async function origin(edge: EdgeTrust | undefined, opts: NodeAdapterOptions = {}) {
  const { events, sink } = collect();
  const telemetry = agentTelemetry({ siteSecret: SECRET, publicHosts: ["shop.example", "www.shop.example"], maxBatchSize: 1, sink, edge, ...opts });
  const server = await listen((req, res) => telemetry(req, res, () => void res.setHeader("content-type", "text/html").end("x")));
  return {
    ...server,
    async see(headers: Record<string, string>, at = "/pricing?x=1") {
      events.length = 0;
      const res = await rawRequest(server.port, { path: at, headers: { host: "shop.example", ...headers } });
      await until(() => events.length === 1);
      return { event: events[0] as RequestEvent, res };
    },
    events,
  };
}
const signed = (over: { url?: string; secret?: string; at?: number; method?: string; verdict?: EdgeVerdict } = {}) =>
  signEdgeVerdict({ method: over.method ?? "GET", url: over.url ?? "https://shop.example/pricing?x=1" }, over.verdict ?? verdict, over.secret ?? SECRET, over.at);

describe("a verdict signed at the edge", () => {
  it("is believed: client address, country and identity come from it", async () => {
    const o = await origin(attested);
    const { event } = await o.see({ ...GOOGLEBOT, ...(await signed()) });
    expect(event).toMatchObject({
      identity: { status: "verified", name: "Googlebot", edgeCheck: { method: "platform", result: "match" } },
      net: { country: "DE", asn: 3320, ip: CLIENT },
      platform: { platform: "cloudflare", channel: "attested_header" },
    });
    expect(problems(event)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    o.close();
  });

  it.each<[string, () => Promise<Record<string, string>>]>([
    ["nothing at all", async () => ({})],
    ["another secret", () => signed({ secret: OTHER })],
    ["another path", () => signed({ url: "https://shop.example/other" })],
    ["another query", () => signed({ url: "https://shop.example/pricing?x=2" })],
    ["another method", () => signed({ method: "POST" })],
    ["another site", () => signed({ url: "https://attacker.example/pricing?x=1" })],
    ["another of our sites", () => signed({ url: "https://www.shop.example/pricing?x=1" })],
    ["an old signature", () => signed({ at: Date.now() - 62_000 })],
    ["a signature from the future", () => signed({ at: Date.now() + 63_000 })],
    ["a changed verdict", async () => ({ ...(await signed()), "x-agent-verdict": btoa(JSON.stringify({ ...verdict, clientIp: "1.1.1.1" })) })],
    ["junk", async () => ({ "x-agent-verdict": "%%%", "x-agent-attest": "v1;x;y" })],
    ["5 KB", async () => ({ "x-agent-verdict": "A".repeat(5000), "x-agent-attest": `v1;${Math.floor(Date.now() / 1000)};${"0".repeat(64)}` })],
  ])("%s is refused, and the CDN's own address accuses nobody", async (_name, headers) => {
    const o = await origin(attested);
    const { event } = await o.see({ ...GOOGLEBOT, ...(await headers()) });
    expect(event.identity).toMatchObject({ status: "claimed", edgeCheck: { result: "not_run" } });
    expect(event.net).toEqual({});
    expect(event.platform).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("without valid proof");
    o.close();
  });

  it("two secrets work while one replaces the other, and weak ones never do", async () => {
    const o = await origin({ mode: "attested", secrets: [OTHER, SECRET] });
    expect((await o.see({ ...GOOGLEBOT, ...(await signed()) })).event.identity!.status).toBe("verified");
    o.close();
    const weak = await origin({ mode: "attested", secrets: ["short"] });
    expect((await weak.see({ ...GOOGLEBOT, ...(await signed({ secret: "short" })) })).event.identity!.status).toBe("claimed");
    weak.close();
  });

  it("holds when the CDN calls the origin by another name", async () => {
    const o = await origin(attested);
    expect((await o.see({ ...GOOGLEBOT, host: "origin-7.internal", ...(await signed()) })).event.identity!.status).toBe("verified");
    expect((await o.see({ ...GOOGLEBOT, host: "origin-7.internal", ...(await signed({ url: "https://attacker.example/pricing?x=1" })) })).event.identity!.status).toBe("claimed");
    o.close();
  });

  it("gives the page event the same client as the page", async () => {
    const o = await origin(attested);
    const person: EdgeVerdict = { platform: "cloudflare", channel: "in_process", clientIp: CLIENT };
    const { res, event } = await o.see({ ...NAVIGATION, ...(await signed({ verdict: person })) });
    const token = /desc="([^"]+)"/.exec(String(res.headers["server-timing"]))![1];
    const post = await signed({ verdict: person, method: "POST", url: "https://shop.example/_a/e" });
    await rawRequest(o.port, { method: "POST", path: "/_a/e", headers: { host: "shop.example", ...NAVIGATION, ...post }, body: snapshot({ t: token }) });
    await until(() => o.events.length === 2);
    expect(o.events[1]).toMatchObject({ kind: "page", binding: { status: "ok", sameClient: true, tokenId: event.tokenId } });
    o.close();
  });

  it("works the same in adapters built on Request", async () => {
    const { events, sink } = collect();
    const mw = astro({ publicHosts: ["shop.example"], edge: attested, maxBatchSize: 1, sink });
    for (const headers of [await signed(), await signed({ secret: OTHER })]) {
      await mw({ request: new Request("http://shop.example/pricing?x=1", { headers: { ...GOOGLEBOT, ...headers } }) }, async () => new Response("x", { headers: { "content-type": "text/html" } }));
    }
    await until(() => events.length === 2);
    expect(events.map((e) => (e as RequestEvent).identity!.status)).toEqual(["verified", "claimed"]);
  });
});

describe("attestRequest, at the edge", () => {
  it("replaces what the client sent", async () => {
    const forged = new Request("https://shop.example/a", { headers: { "x-agent-verdict": "forged", "x-agent-attest": "forged", "x-own": "1" } });
    const out = await attestRequest(forged, cloudflareVerdict({ country: "DE" }, CLIENT), SECRET);
    expect(out.headers.get("x-own")).toBe("1");
    expect(JSON.parse(atob(out.headers.get("x-agent-verdict")!))).toMatchObject({ clientIp: CLIENT, country: "DE" });
    expect(out.headers.get("x-agent-attest")).toMatch(/^v1;\d+;[0-9a-f]{64}$/);
  });
  it("without a good secret still removes them, and does not break the site", async () => {
    for (const secret of [undefined, "", "short"]) {
      const out = await attestRequest(new Request("https://shop.example/a", { headers: { "x-agent-verdict": "forged", "x-agent-attest": "forged" } }), verdict, secret);
      expect(out.headers.has("x-agent-verdict") || out.headers.has("x-agent-attest")).toBe(false);
    }
  });
});

describe("an origin behind a CDN", () => {
  const cf = { "cf-connecting-ip": CLIENT, "cf-ipcountry": "DE", "cf-verified-bot": "true", "cf-bot-score": "0" };
  const proof = { type: "shared_secret", header: "x-origin-key", secrets: [SECRET] } as const;

  it("reads Cloudflare's headers only next to the secret that the CDN adds", async () => {
    const o = await origin({ mode: "origin_behind", platform: "cloudflare", proof, botHeaders: true });
    const good = (await o.see({ ...GOOGLEBOT, ...cf, "x-origin-key": SECRET })).event;
    expect(good).toMatchObject({ identity: { status: "verified" }, net: { country: "DE" }, platform: { channel: "shared_secret", bot: { status: "verified" } } });
    expect(good.platform!.automation).toBeUndefined(); // Score 0 means "not computed".
    expect(JSON.stringify(good)).not.toContain(SECRET);
    for (const extra of [{}, { "x-origin-key": OTHER }, { "x-origin-key": SECRET.slice(1) }] as Array<Record<string, string>>) {
      const bad = (await o.see({ ...GOOGLEBOT, ...cf, ...extra })).event;
      expect(bad).toMatchObject({ identity: { status: "claimed" }, platform: null, net: {} });
    }
    o.close();
  });

  it("believes Cloudflare's bot headers only when told that the zone writes them", async () => {
    const o = await origin({ mode: "origin_behind", platform: "cloudflare", proof });
    const { event } = await o.see({ ...GOOGLEBOT, ...cf, "cf-ja4": "t13d", "x-origin-key": SECRET });
    expect(event).toMatchObject({ identity: { status: "claimed", edgeCheck: { method: "ip_snapshot", result: "no_coverage" } }, net: { country: "DE" }, platform: { channel: "shared_secret" } });
    expect(event.platform).not.toHaveProperty("bot");
    expect(event.platform).not.toHaveProperty("ja4");
    o.close();
  });

  it("forged platform headers do nothing without the option", async () => {
    const o = await origin(undefined);
    const { event } = await o.see({ ...GOOGLEBOT, ...cf, ...(await signed()), "cloudfront-viewer-address": "66.249.66.1:1" });
    expect(event).toMatchObject({ identity: { status: "claimed" }, platform: null, net: {} });
    o.close();
  });

  it("a reader of your own can add bot labels; when it fails, the request goes on", async () => {
    const read = (h: Headers) => ({ clientIp: CLIENT, bot: { status: "verified" as const, name: h.get("x-amzn-waf-bot")! } });
    const o = await origin({ mode: "origin_behind", platform: "cloudfront", proof: { type: "private_network" }, read });
    expect((await o.see({ "user-agent": "x", "x-amzn-waf-bot": "GPTBot" })).event).toMatchObject({ identity: { status: "verified", name: "GPTBot", operator: "openai" }, platform: { platform: "cloudfront", channel: "private_network" } });
    o.close();
    const broken = await origin({ mode: "origin_behind", platform: "fastly", proof: { type: "private_network" }, read: () => { throw new Error("bug"); } });
    const { res, event } = await broken.see(GOOGLEBOT);
    expect(res.status).toBe(200);
    expect(event.identity!.status).toBe("claimed");
    broken.close();
  });

  it("nothing in here can take the site down, not even a broken clock", async () => {
    const o = await origin(attested, { nowMs: () => { throw new Error("clock"); } });
    expect((await rawRequest(o.port, { headers: { host: "shop.example", ...(await signed()) } })).status).toBe(200);
    o.close();
    const mw = astro({ edge: attested, nowMs: () => { throw new Error("clock"); } });
    expect((await mw({ request: new Request("https://shop.example/") }, async () => new Response("ok"))).status).toBe(200);
  });

  it("CloudFront joins address and port", () => {
    const at = (a: string) => cloudfrontHeaderFacts(new Headers({ "cloudfront-viewer-address": a })).clientIp;
    expect(at("198.51.100.10:46532")).toBe("198.51.100.10");
    expect(at("2001:db8:85a3:0:0:8a2e:370:7334:46532")).toBe("2001:db8:85a3:0:0:8a2e:370:7334");
  });

  it("odd values never reach an event", () => {
    const odd = { platform: "x", clientIp: "<script>", asn: -1, country: "x".repeat(99), ja4: 5, bot: { status: "sure", name: {} }, automation: { score: 0, class: 7, corporateProxy: "yes" }, extra: 1 };
    expect(cleanVerdict(odd, "fastly", "mtls")).toEqual({ platform: "fastly", channel: "mtls" });
    for (const raw of [null, 5, "x", {}, odd]) expect(cleanVerdict(raw, undefined, "attested_header")).toBeNull();
  });
});

describe("mutual TLS on a real server", () => {
  it("accepts the pinned client certificate and no other", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-tls-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const make = (name: string) => {
      const [key, cert] = [path.join(dir, `${name}.key`), path.join(dir, `${name}.crt`)];
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", `/CN=${name}`], { stdio: "pipe" });
      const fingerprint = execFileSync("openssl", ["x509", "-in", cert, "-noout", "-fingerprint", "-sha256"], { encoding: "utf8" }).split("=")[1]!.trim();
      return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), fingerprint };
    };
    const [server, cdn, stranger] = [make("server"), make("cdn"), make("stranger")];
    const { events, sink } = collect();
    const telemetry = agentTelemetry({ maxBatchSize: 1, sink, edge: { mode: "origin_behind", platform: "cloudflare", proof: pinnedCertificate([cdn!.fingerprint]), botHeaders: true } });
    const s = https.createServer({ key: server!.key, cert: server!.cert, requestCert: true, rejectUnauthorized: false }, (req, res) => telemetry(req, res, () => void res.setHeader("content-type", "text/html").end("x")));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    for (const client of [cdn, stranger, undefined]) {
      await new Promise<void>((resolve, reject) => {
        https.get({ port: (s.address() as AddressInfo).port, host: "127.0.0.1", rejectUnauthorized: false, agent: false, key: client?.key, cert: client?.cert, headers: { ...GOOGLEBOT, "cf-verified-bot": "true" } }, (res) => res.resume().on("end", resolve)).on("error", reject);
      });
    }
    await until(() => events.length === 3);
    expect(events.map((e) => (e as RequestEvent).identity!.status)).toEqual(["verified", "claimed", "claimed"]);
    expect((events[0] as RequestEvent).platform!.channel).toBe("mtls");
    s.close();
  });
});
