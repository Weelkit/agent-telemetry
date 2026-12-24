/**
 * Attacks that worked once, and must not work again.
 * Each test states what has to hold instead.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkWebBotAuth,
  cloudflareVerdict,
  createObserver,
  DEFAULT_IP_SNAPSHOT,
  defaultKeyStore,
  explainRequest,
  findSigner,
} from "./helpers/internal";
import { negotiateMarkdownResponse } from "../src/markdown";
import { withAgentTelemetry } from "../src/adapters/cloudflare";
import { agentTelemetry as honoAgentTelemetry } from "../src/adapters/hono";
import { createNextProxy } from "../src/adapters/next";
import { agentTelemetry as nodeAgentTelemetry } from "../src/adapters/node";
import type { TelemetryEvent, RequestEvent } from "../src/types";
import { makeKey, sign } from "./helpers/sign";
import { until } from "./helpers/victim";

describe("Adversarial Regression Suite", () => {
  beforeEach(() => {
    defaultKeyStore.clear();
  });

  it("NEVER defaults non-browser HTTP clients, empty UA, HeadlessChrome, AhrefsBot, or Slackbot to human/browser", async () => {
    const cases = [
      { ua: "curl/8.14.1", expectClient: "http_client", expectActor: "automation" },
      { ua: "python-requests/2.32.3", expectClient: "http_client", expectActor: "automation" },
      { ua: "Go-http-client/2.0", expectClient: "http_client", expectActor: "automation" },
      { ua: "node", expectClient: "http_client", expectActor: "automation" },
      { ua: "Wget/1.21.4", expectClient: "http_client", expectActor: "automation" },
      { ua: "", expectClient: "unknown", expectActor: "unknown" },
      {
        ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
        expectClient: "automated_browser",
        expectActor: "automation",
      },
      { ua: "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)", expectClient: "unknown", expectActor: "other_bot" },
      { ua: "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", expectClient: "unknown", expectActor: "unfurler" },
    ];

    for (const c of cases) {
      const headers = new Headers();
      if (c.ua) headers.set("user-agent", c.ua);
      const trace = await explainRequest({ method: "GET", url: "https://example.com/", headers });
      expect(trace.tracked).toBe(true);
      expect(trace.event?.client.kind, `UA=${c.ua}`).toBe(c.expectClient);
      expect(trace.event?.hint, `UA=${c.ua}`).toBe(c.expectActor);
      expect(trace.event?.hint).not.toBe("browser_pending");
    }
  });

  it("accuses only with a list that its operator calls complete, and never over IPv6 when the list has none", async () => {
    const residentialIp = "198.51.100.77";
    // Fixed at the snapshot's own date: an old list may not accuse anyone, whenever this test runs.
    const nowMs = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) + 60_000;

    // DuckDuckGo says that requests from other addresses are not DuckDuckBot -> mismatch + automation
    const duckSpoof = await explainRequest(
      { method: "GET", url: "https://example.com/", headers: new Headers({ "user-agent": "DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)" }) },
      { platform: { platform: "cloudflare", clientIp: residentialIp }, nowMs: () => nowMs },
    );
    expect(duckSpoof.event?.identity).toMatchObject({ status: "mismatch", name: "DuckDuckBot" });
    expect(duckSpoof.event?.hint).toBe("automation");

    // OpenAI and Google publish lists without calling them complete -> a miss proves nothing
    for (const [ua, name, hint] of [["GPTBot/1.2", "GPTBot", "ai_training_crawler"], ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Googlebot", "search_crawler"]] as const) {
      const unlisted = await explainRequest(
        { method: "GET", url: "https://example.com/", headers: new Headers({ "user-agent": ua }) },
        { platform: { platform: "cloudflare", clientIp: residentialIp }, nowMs: () => nowMs },
      );
      expect(unlisted.event).toMatchObject({ identity: { status: "claimed", name }, hint });
      expect(unlisted.event?.client.evidence).toContain("ip_range_unlisted_non_exhaustive:weak");
    }

    // ClaudeBot (SAIL exhaustive=false) outside published IP list -> unlisted (NEVER false spoof, NEVER verified)
    const claudeUnlisted = await explainRequest(
      { method: "GET", url: "https://example.com/", headers: new Headers({ "user-agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0)" }) },
      { platform: { platform: "cloudflare", clientIp: residentialIp }, nowMs: () => nowMs },
    );
    expect(claudeUnlisted.event?.identity?.status).toBe("claimed");
    expect(claudeUnlisted.event?.hint).toBe("ai_training_crawler");

    // DuckDuckBot over IPv6, which its list does not cover -> no accusation either
    const duckIpv6 = await explainRequest(
      { method: "GET", url: "https://example.com/", headers: new Headers({ "user-agent": "DuckDuckBot/1.1" }) },
      { platform: { platform: "cloudflare", clientIp: "2606:2800:220:1:248:1893:25c8:1946" }, nowMs: () => nowMs },
    );
    expect(duckIpv6.event).toMatchObject({ identity: { status: "claimed", edgeCheck: { result: "no_coverage" } }, hint: "search_crawler" });
  });

  it("attacker-controlled Signature-Agent origins NEVER become verified and NEVER trigger outbound fetches", async () => {
    const key = await makeKey("atk1");
    const nowSec = 1_800_000_000;
    const fetchSpy = vi.fn();

    for (const origin of [
      "https://openai-agents.attacker.example",
      "https://claude-bot.attacker.example",
      "https://pineapple.example",
      "https://metadata-cdn.example",
    ]) {
      const url = "https://victim.example/pricing";
      const headers = await sign({ key, url, agent: `"${origin}"`, nowSec });
      const res = await checkWebBotAuth(url, headers, {
        nowMs: nowSec * 1000,
        publicHosts: ["victim.example"],
        fetchKeyDirectory: fetchSpy,
        waitUntil: (p) => void p,
      });
      expect(res.evidence, origin).toMatchObject({ outcome: "unverified", reason: "signer-not-allowlisted", signer: origin });
      expect(res.signer).toBeUndefined();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Node adapter (trustProxy: false) ignores client-forged CF-Connecting-IP and X-Forwarded-For", async () => {
    const events: TelemetryEvent[] = [];
    const mw = nodeAgentTelemetry({
      site: "example.com",
      sink: { async send(batch) { events.push(...batch); } },
      customIpRanges: { "openai-gptbot": ["20.171.206.0/24"] },
    });

    const server = http.createServer((req, res) => mw(req, res, () => res.setHeader("content-type", "text/html").end("ok")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const forged = { "user-agent": "GPTBot/1.2", "cf-connecting-ip": "20.171.206.9", "x-forwarded-for": "20.171.206.9" };
    await (await fetch(`http://127.0.0.1:${port}/pricing`, { headers: forged })).text();
    await until(() => mw.stats.queued === 1);
    await mw.shutdown();
    server.close();

    expect(events).toHaveLength(1);
    const ev = events[0] as RequestEvent;
    expect(ev.identity).toMatchObject({ status: "claimed", edgeCheck: { method: "none", result: "not_run" } });
    expect(ev.net).toEqual({});
  });

  it("rejects signatures missing created/expires, >24h validity windows, or expired timestamps", async () => {
    const key = await makeKey();
    const nowSec = 1_800_000_000;
    await defaultKeyStore.prime(findSigner("https://chatgpt.com")!, [key.jwk], 60_000, nowSec * 1000);
    const url = "https://example.com/";
    const check = async (params: string, atSec: number) =>
      (await checkWebBotAuth(url, await sign({ key, url, nowSec, params }), { nowMs: atSec * 1000, publicHosts: ["example.com"] })).evidence;
    const tail = `keyid="${key.thumbprint}";tag="web-bot-auth"`;

    expect(await check(tail, nowSec + 31_536_000)).toMatchObject({ outcome: "invalid", reason: "missing-created-or-expires" });
    expect(await check(`created=${nowSec};expires=${nowSec + 90_000};${tail}`, nowSec + 10)).toMatchObject({ outcome: "invalid", reason: "invalid-validity-window" });
    expect(await check(`created=${nowSec};expires=${nowSec + 60};${tail}`, nowSec + 120)).toMatchObject({ outcome: "invalid", reason: "expired" });
    expect(await check(`created=${nowSec};expires=${nowSec + 60};${tail}`, nowSec + 10)).toMatchObject({ outcome: "verified" });
  });

  it("isolate determinism — two independent observers emit identical classification & visitorKey", async () => {
    const fixedNow = () => 1_800_000_000_000;
    const obsA = createObserver({ site: "example.com", siteSecret: "0123456789abcdef0123456789abcdef", nowMs: fixedNow });
    const obsB = createObserver({ site: "example.com", siteSecret: "0123456789abcdef0123456789abcdef", nowMs: fixedNow });

    const req = {
      method: "GET",
      url: "https://example.com/pricing",
      headers: new Headers({
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-site": "none",
        "sec-ch-ua": '"Chromium";v="131", "Not_A Brand";v="24"',
      }),
    };
    const platform = { platform: "cloudflare" as const, clientIp: "81.2.69.142", country: "GB", asn: 2856 };

    const a = await obsA.observe({ request: req, status: 200, contentType: "text/html", platform });
    const b = await obsB.observe({ request: req, status: 200, contentType: "text/html", platform });

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.client).toEqual(b!.client);
    expect(a!.identity).toEqual(b!.identity);
    expect(a!.hint).toEqual(b!.hint);
    expect(a!.net).toEqual(b!.net);
    // Browser traffic NEVER exposes raw IP!
    expect(a!.net.ip).toBeUndefined();
    expect(JSON.stringify(a)).not.toContain("81.2.69");
    expect(a!.net.visitorKey).toMatch(/^k_/);
  });

  it("Markdown negotiation respects q=0, sets Vary: Accept on BOTH variants, distinct ETag, and skips HTML on prebuilt", async () => {
    const htmlRes = () =>
      Promise.resolve(
        new Response("<html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>Simple.</p></main></body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            etag: '"v1-abc"',
            "cache-control": "public, max-age=300",
          },
        }),
      );

    // text/markdown;q=0 MUST serve HTML + Vary: Accept
    const qZeroReq = new Request("https://example.com/pricing", {
      headers: { accept: "text/html, text/markdown;q=0" },
    });
    const rHtml = await negotiateMarkdownResponse(qZeroReq, htmlRes);
    expect(rHtml.variant).toBe("html");
    expect(rHtml.response.headers.get("content-type")).toContain("text/html");
    expect(rHtml.response.headers.get("vary")).toContain("Accept");
    expect(rHtml.response.headers.get("link")).toContain('rel="alternate"; type="text/markdown"');

    // Explicit text/markdown preference -> Markdown with distinct ETag + Vary: Accept + private on cdnVaryUnsafe
    const mdReq = new Request("https://example.com/pricing", {
      headers: { accept: "text/markdown, text/html;q=0.5" },
    });
    const rMd = await negotiateMarkdownResponse(mdReq, htmlRes, { cdnVaryUnsafe: true });
    expect(rMd.variant).toBe("markdown");
    expect(rMd.response.headers.get("etag")).toBe('W/"v1-abc-md"');
    expect(rMd.response.headers.get("vary")).toContain("Accept");
    expect(rMd.response.headers.get("cache-control")).toBe("private");

    // Prebuilt Markdown NEVER invokes renderHtml()
    const renderSpy = vi.fn(htmlRes);
    const rPrebuilt = await negotiateMarkdownResponse(mdReq, renderSpy, {
      prebuiltResolver: () => "# Prebuilt Pricing",
    });
    expect(rPrebuilt.variant).toBe("markdown");
    expect(renderSpy).not.toHaveBeenCalled();
    expect(await rPrebuilt.response.text()).toBe("# Prebuilt Pricing");
  });

  it("Hono adapter handles immutable Response headers and throwing c.executionCtx without crashing", async () => {
    const events: TelemetryEvent[] = [];
    const mw = honoAgentTelemetry({
      site: "example.com",
      siteSecret: "0123456789abcdef0123456789abcdef",
      sink: { async send(b) { events.push(...b); } },
    });

    // Simulate a frozen/immutable Response headers object (like Cloudflare fetch()/ASSETS.fetch())
    const origRes = new Response("<h1>Hi</h1>", { status: 200, headers: { "content-type": "text/html" } });
    Object.defineProperty(origRes.headers, "append", {
      value: () => { throw new TypeError("Can't modify immutable headers."); },
    });

    const ctx = {
      req: {
        raw: new Request("https://example.com/"),
      },
      env: undefined,
      res: origRes,
      get executionCtx(): never {
        throw new Error("This context has no ExecutionContext");
      },
    };

    await expect(mw(ctx, async () => {})).resolves.toBeUndefined();
    expect(ctx.res.headers.get("server-timing")).toContain('wk;desc="wk2.');
  });

  it("Next.js proxy on a Vercel Priority project records status: null, reads x-real-ip only, and fuses Vercel bot headers", async () => {
    const events: TelemetryEvent[] = [];
    const proxyFn = createNextProxy({
      site: "example.com",
      platform: "vercel",
      vercelBotHeaders: "priority_project",
      sink: { async send(b) { events.push(...b); } },
    });

    const pending: Promise<unknown>[] = [];
    const req = new Request("https://example.com/missing-page", {
      headers: {
        "user-agent": "GPTBot/1.2",
        "x-real-ip": "198.51.100.99",
        "x-forwarded-for": "20.171.206.9",
        "x-vercel-bot-status": "impersonation",
        "x-vercel-bot-name": "GPTBot",
      },
    });
    const res = await proxyFn(req, { waitUntil: (p: Promise<unknown>) => { pending.push(p); } });
    await Promise.all(pending);

    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(events).toHaveLength(1);
    const ev = events[0] as RequestEvent;
    expect(ev.request.status).toBeNull();
    expect(ev.identity?.status).toBe("mismatch");
    expect(ev.hint).toBe("automation");
  });

  it("verifies BOTH Google-Agent dictionary form (key=\"g\") and OpenAI string form", async () => {
    const key = await makeKey("goog-k1");
    const nowSec = 1_800_000_000;
    const url = "https://example.com/products";
    for (const agent of ["https://chatgpt.com", "https://agent.bot.goog"]) {
      await defaultKeyStore.prime(findSigner(agent)!, [key.jwk], 60_000, nowSec * 1000);
    }
    const opts = { nowMs: nowSec * 1000, publicHosts: ["example.com"] };

    const google = await sign({
      key,
      url,
      nowSec,
      agent: 'g="https://agent.bot.goog"',
      components: '"@authority" "signature-agent";key="g"',
      params: `created=${nowSec - 5};expires=${nowSec + 300};keyid="goog-k1";tag="web-bot-auth"`, // Google's kid is not a thumbprint
    });
    const googleRes = await checkWebBotAuth(url, google, opts);
    expect(googleRes.evidence?.outcome).toBe("verified");
    expect(googleRes.signer).toMatchObject({ operator: "google", actor: "ai_agent" });

    const openaiRes = await checkWebBotAuth(url, await sign({ key, url, nowSec }), opts);
    expect(openaiRes.evidence?.outcome).toBe("verified");
    expect(openaiRes.signer?.operator).toBe("openai");
  });

  it("preserves core AEO surfaces (/robots.txt, /sitemap.xml, .pdf) and real .php/.aspx pages", async () => {
    const cases = [
      { ua: "GPTBot/1.2", path: "/robots.txt", surface: "robots_txt" },
      { ua: "ClaudeBot/1.0", path: "/whitepaper.pdf", surface: "pdf" },
      { ua: "ChatGPT-User/1.0", path: "/product.php", surface: "html" },
      { ua: "OAI-SearchBot/1.0", path: "/sitemap.xml", surface: "sitemap" },
      { ua: "PerplexityBot/1.0", path: "/Default.aspx", surface: "html" },
    ];
    for (const c of cases) {
      const trace = await explainRequest({
        method: "GET",
        url: `https://example.com${c.path}`,
        headers: new Headers({ "user-agent": c.ua }),
      });
      expect(trace.tracked, c.path).toBe(true);
      expect(trace.event?.request.surface, c.path).toBe(c.surface);
    }
  });

  it("Cloudflare verified categories map cleanly to other_bot; low bot score on curl stays http_client", async () => {
    for (const [cat, actor] of [
      ["Page Preview", "unfurler"],
      ["Monitoring & Analytics", "monitor"],
      ["Accessibility", "other_bot"],
      ["Search Engine Optimization", "other_bot"],
      ["A category added tomorrow", "other_bot"],
    ] as const) {
      const trace = await explainRequest(
        { method: "GET", url: "https://example.com/", headers: new Headers({ "user-agent": "CustomTool/1.0" }) },
        { platform: { platform: "cloudflare", edge: cloudflareVerdict({ verifiedBotCategory: cat, botManagement: { verifiedBot: true } }) } },
      );
      expect(trace.event?.identity?.status, cat).toBe("verified");
      expect(trace.event?.hint, cat).toBe(actor);
    }

    // curl with CF bot score 1 -> http_client (NOT automated_browser)
    const curlCf = await explainRequest(
      { method: "GET", url: "https://example.com/", headers: new Headers({ "user-agent": "curl/8.14.1" }) },
      { platform: { platform: "cloudflare", edge: cloudflareVerdict({ botManagement: { score: 1, verifiedBot: false } }) } },
    );
    expect(curlCf.event?.client.kind).toBe("http_client");
    expect(curlCf.event?.hint).toBe("automation");
  });

  it("drops Next-Router-Prefetch for ANY value (1, 2, 3, 4) and never counts X-Moz: prefetch as a view", async () => {
    for (const val of ["1", "2", "3", "4"]) {
      const trace = await explainRequest({
        method: "GET",
        url: "https://example.com/docs",
        headers: new Headers({ "next-router-prefetch": val }),
      });
      expect(trace.tracked, `Next-Router-Prefetch=${val}`).toBe(false);
      expect(trace.dropReason).toBe("framework_data");
    }

    const moz = await explainRequest({
      method: "GET",
      url: "https://example.com/docs",
      headers: new Headers({ "x-moz": "prefetch" }),
    });
    expect(moz.event).toMatchObject({ request: { purpose: "prefetch", outcome: "speculative" }, hint: "unknown" });
  });

  it("Cloudflare adapter performs ZERO crypto.getRandomValues work at module scope", () => {
    const spy = vi.spyOn(crypto, "getRandomValues");
    const wrapped = withAgentTelemetry({
      fetch: async () => new Response("ok"),
    });
    expect(typeof wrapped.fetch).toBe("function");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
