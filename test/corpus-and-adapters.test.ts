/**
 * Corpus-driven tests: real browser header families, registry accuracy, Astro 6 / Node / Cloudflare
 * adapter contracts, and what the built script may contain.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  detectAiReferral,
  explainRequest,
  matchDeclaredBot,
} from "./helpers/internal";
import { agentTelemetry as astroAgentTelemetry } from "../src/adapters/astro";
import { withAgentTelemetry } from "../src/adapters/cloudflare";
import type { TelemetryEvent, RequestEvent } from "../src/types";

describe("Browser Header Corpus & Registry Accuracy", () => {
  it("recognizes real Chrome, Firefox (no Client Hints), and Safari 18 (no Client Hints, no Sec-Fetch-User) as browser", async () => {
    const browsers: Array<{ name: string; headers: Record<string, string> }> = [
      {
        name: "Chrome 131",
        headers: {
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-user": "?1",
          "sec-ch-ua": '"Chromium";v="131"',
        },
      },
      {
        name: "Firefox 132 (no Client Hints)",
        headers: {
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-GB,en;q=0.5",
          "sec-fetch-site": "none",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-user": "?1",
        },
      },
      {
        name: "Safari 18 (no Client Hints, no Sec-Fetch-User)",
        headers: {
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          "sec-fetch-site": "none",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      },
    ];

    for (const b of browsers) {
      const trace = await explainRequest({
        method: "GET",
        url: "https://example.com/blog/aeo",
        headers: new Headers(b.headers),
      });
      expect(trace.event?.client.kind, b.name).toBe("browser");
      expect(trace.event?.hint, b.name).toBe("browser_pending");
    }
  });

  it("abstains on a browser UA without Fetch Metadata: a stripping proxy, an old browser and a script look the same", async () => {
    const spoofedChrome = await explainRequest({
      method: "GET",
      url: "https://example.com/",
      headers: new Headers({
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        accept: "text/html",
        "accept-language": "en-US",
      }),
    });
    expect(spoofedChrome.event?.client.kind).toBe("unknown");
    expect(spoofedChrome.event?.hint).toBe("unknown");

    // Legacy Safari 15 (before 16.4 Fetch Metadata support) -> unknown, never human and never http_client
    const legacySafari = await explainRequest({
      method: "GET",
      url: "https://example.com/",
      headers: new Headers({
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Safari/605.1.15",
        accept: "text/html",
        "accept-language": "en-US",
      }),
    });
    expect(legacySafari.event?.client.kind).toBe("unknown");
    expect(legacySafari.event?.hint).toBe("unknown");
  });

  it("never matches robotsOnly tokens (Google-Extended, Applebot-Extended) against User-Agent", () => {
    expect(matchDeclaredBot("Google-Extended")).toBeNull();
    expect(matchDeclaredBot("Applebot-Extended")).toBeNull();
    expect(matchDeclaredBot("GoogleOther")?.actor).toBe("other_bot");
    expect(matchDeclaredBot("Google-CloudVertexBot")?.actor).toBe("ai_search_crawler");
  });

  it("recognizes copilot.com as AI referral and excludes kagi.com", () => {
    expect(detectAiReferral("https://copilot.com/", "https://example.com/pricing", "example.com")).toEqual({
      source: "copilot",
      via: "referrer",
    });
    expect(detectAiReferral(null, "https://example.com/?utm_source=copilot.com", "example.com")).toEqual({
      source: "copilot",
      via: "utm",
    });
    expect(detectAiReferral("https://kagi.com/", "https://example.com/pricing", "example.com")).toBeNull();
  });

  it("Astro 6 adapter guards throwing clientAddress and uses locals.cfContext.waitUntil", async () => {
    const events: TelemetryEvent[] = [];
    const waitUntilCalls: Promise<unknown>[] = [];
    const onRequest = astroAgentTelemetry({
      site: "example.com",
      siteSecret: "0123456789abcdef0123456789abcdef",
      sink: { async send(b) { events.push(...b); } },
    });

    const ctx = {
      request: new Request("https://example.com/docs", {
        headers: {
          "user-agent": "GPTBot/1.2",
        },
      }),
      get clientAddress(): never {
        throw new Error("clientAddress is not available");
      },
      locals: {
        cfContext: {
          waitUntil: (p: Promise<unknown>) => { waitUntilCalls.push(p); },
        },
      },
    };

    const res = await onRequest(ctx, async () => new Response("<h1>Docs</h1>", { status: 200, headers: { "content-type": "text/html" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("server-timing")).toContain('wk;desc="wk2.');
    expect(waitUntilCalls.length).toBeGreaterThan(0);
    await Promise.all(waitUntilCalls);
    expect(events).toHaveLength(1);
    expect((events[0] as RequestEvent).identity?.name).toBe("GPTBot");
  });

  it("Cloudflare adapter reads request.cf strictly and ignores spoofed cf-verified-bot-category header", async () => {
    const events: TelemetryEvent[] = [];
    const pending: Promise<unknown>[] = [];
    const worker = withAgentTelemetry<unknown>(
      { fetch: async () => new Response("<h1>Hi</h1>", { status: 200, headers: { "content-type": "text/html" } }) },
      { site: "example.com", siteSecret: "0123456789abcdef0123456789abcdef", sink: { async send(b) { events.push(...b); } } },
    );

    const req = new Request("https://example.com/", {
      headers: {
        "user-agent": "curl/8.14.1",
        "cf-connecting-ip": "198.51.100.5",
        "cf-verified-bot-category": "AI Crawler", // attacker-sent header MUST be ignored!
      },
    });
    (req as Request & { cf?: unknown }).cf = { country: "US", asn: 13335, botManagement: { score: 5, verifiedBot: false } };

    await worker.fetch(req, {}, { waitUntil: (p) => { pending.push(p); } });
    await Promise.all(pending);

    expect(events).toHaveLength(1);
    const ev = events[0] as RequestEvent;
    expect(ev.identity).toBeNull();
    expect(ev.client.kind).toBe("http_client");
    expect(ev.hint).toBe("automation");
  });

  it("built dist/beacon.global.js contains ZERO fingerprinting, scoring, or layout-read code", () => {
    const bundlePath = path.resolve(__dirname, "../dist/beacon.global.js");
    const src = fs.readFileSync(bundlePath, "utf8");
    for (const forbidden of ["webgl", "UNMASKED_RENDERER", "innerText", "isLikelyBrowserAgent", "exact_center", "ballistic_teleport"]) {
      expect(src.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    vi.restoreAllMocks();
  });
});
