/** Every event the SDK can produce fits the published schema, with no field the schema does not name. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cloudflareVerdict, createObserver, DEFAULT_IP_SNAPSHOT, SDK_VERSION, vercelVerdict, type EdgeVerdict } from "./helpers/internal";
import { envelope } from "../src/sinks/http";
import { NAVIGATION, SECRET, snapshot } from "./helpers/http";
import { problems } from "./helpers/schema";
import { makeKey, sign } from "./helpers/sign";

const NOW = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) + 60_000;
const observer = createObserver({ siteSecret: SECRET, publicHosts: ["shop.example"], nowMs: () => NOW, trackApi: true, sink: { async send() {} } });

describe("schema version 3", () => {
  it("generated files match their sources", () => {
    for (const script of ["gen-schema-types.mjs", "build-beacon.mjs"]) execFileSync(process.execPath, [path.resolve(__dirname, "../scripts", script), "--check"], { stdio: "pipe" });
  });

  it("holds for every combination of sender, answer and platform", async () => {
    const people = JSON.parse(fs.readFileSync(path.resolve(__dirname, "fixtures/corpus/people.json"), "utf8")) as Array<{ headers: Record<string, string> }>;
    const key = await makeKey();
    const signed = Object.fromEntries(await sign({ key, url: "https://shop.example/a", nowSec: NOW / 1000 }));
    const senders: Array<Record<string, string>> = [
      ...people.map((p) => p.headers), {}, signed, { ...signed, "user-agent": "GPTBot/1.2" },
      ...["GPTBot/1.2", "Googlebot/2.1", "ClaudeBot/1.0", "curl/8", "x".repeat(5000), "HeadlessChrome/1", "Slackbot 1.0"].map((ua) => ({ "user-agent": ua })),
      { ...NAVIGATION, referer: "https://chatgpt.com/" }, { ...NAVIGATION, "sec-purpose": "prefetch;prerender", "if-none-match": "x" }, { "signature-agent": "junk", signature: "junk" },
    ];
    const answers: Array<[string, string, number | null, string | null]> = [
      ["GET", "/a", 200, "text/html; charset=utf-8"], ["GET", `/${"é/".repeat(900)}`, 404, "text/html"], ["GET", "/a?utm_source=perplexity.ai", null, null],
      ["HEAD", "/a", 304, null], ["POST", "/mcp", 599, "text/event-stream"], ["GET", "/a.pdf", 301, "???"],
    ];
    const edges: Array<EdgeVerdict | undefined> = [
      undefined, cloudflareVerdict({ country: "US", asn: 1, verifiedBotCategory: "AI Crawler", botManagement: { score: 7, verifiedBot: true, ja4: "t13d", corporateProxy: true, jsDetection: { passed: false } } }, "203.0.113.5"),
      vercelVerdict(new Headers({ "x-vercel-bot-status": "impersonation", "x-vercel-bot-name": "googlebot", "x-vercel-bot-category": "search_engine_crawler" }), true),
    ];
    let events = 0;
    for (const headers of senders) for (const [method, url, status, contentType] of answers) for (const edge of edges) {
      const request = { method, url: `https://shop.example${url}`, headers: new Headers(headers) };
      const platform = { platform: "node" as const, clientIp: "203.0.113.5", country: "de", asn: 5, edge };
      const token = await observer.mintToken({ request, status, contentType, platform });
      const event = await observer.observe({ request, status, contentType, platform, tokenId: token?.tokenId, mcp: { method: "tools/call", tool: "x", batch: 2 }, waitForKeys: false });
      if (!event) continue;
      events++;
      expect(problems(event), JSON.stringify([headers, url, status])).toEqual([]);
      if (!token) continue;
      const page = await observer.observePage({ body: snapshot({ t: token.token, e: 1, u: "x", r: "https://chatgpt.com", ah: "dia", at: 1 }), request: { ...request, headers: new Headers() }, platform });
      expect(problems(page)).toEqual([]);
      expect(problems(envelope([event, page!]), "Envelope")).toEqual([]);
    }
    expect(events).toBeGreaterThan(900);
  });

  it("the checker itself notices wrong and unknown fields", async () => {
    const event = (await observer.observe({ request: { method: "GET", url: "https://shop.example/", headers: new Headers(NAVIGATION) }, status: 200, platform: { platform: "node" } }))!;
    expect(problems(event)).toEqual([]);
    expect(problems({ ...event, extra: 1 })).not.toEqual([]);
    expect(problems({ ...event, hint: "human" })).not.toEqual([]);
    expect(problems({ ...event, request: { ...event.request, status: "200" } })).not.toEqual([]);
  });

  it("reports the version that is in package.json", async () => {
    expect(SDK_VERSION).toBe(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")).version);
  });
});
