/** Regression tests for bots, address lists and referrals. */

import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { compileCidrs, isPublicIp, normalizeClientIp, parseCidr, parseIpv4 } from "../src/cidr";
import { resetWarnings } from "../src/detached";
import { findSigner } from "../src/registry";
import {
  BOT_REGISTRY,
  createObserver,
  createSnapshotMatcher,
  DEFAULT_IP_SNAPSHOT,
  detectAiReferral,
  explainRequest,
  FEEDS,
  findByPlatformName,
  mapVerifiedCategory,
  matchDeclaredBot,
  SIGNER_ALLOWLIST,
  unknownProductOf,
} from "./helpers/internal";
import type { RequestEvent } from "../src/types";
import { defaultKeyStore } from "../src/keys";
import { SECRET } from "./helpers/http";
import { makeKey, sign } from "./helpers/sign";
import { extractPrefixes, parseSail, reviewFeed } from "../src/feeds";
// @ts-expect-error plain JavaScript module without types
import { refresh } from "../scripts/update-registry.mjs";
import { checkLists } from "../src/cli/doctor";

const HOUR = 3_600_000;
const FRESH = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) + 60_000;
const OUTSIDE = "198.51.100.77";
const first = (feed: string, v: 4 | 6 = 4) => DEFAULT_IP_SNAPSHOT.feeds[feed]!.cidrs.find((c) => c.includes(":") === (v === 6))!.split("/")[0]!;
const see = async (ua: string, clientIp?: string, nowMs = FRESH, url = "https://shop.example/", headers: Record<string, string> = {}) =>
  (await explainRequest({ method: "GET", url, headers: new Headers({ "user-agent": ua, ...headers }) }, { platform: { platform: "node", clientIp }, nowMs: () => nowMs }))
    .event as RequestEvent;

beforeEach(resetWarnings);

describe("every bot is compared with its own vendor's list", () => {
  it.each([
    ["Claude-Agent", "anthropic-claude-agent"],
    ["GoogleOther", "google-common"],
    ["Google-CloudVertexBot", "google-common"],
    ["Google-GeminiNotebook", "google-user-triggered"],
    ["Google-Agent", "google-agents"],
    ["OAI-AdsBot", "openai-adsbot"],
    ["Amazonbot", "amazonbot"],
    ["Amzn-User", "amzn-user"],
    ["Amzn-SearchBot", "amzn-searchbot"],
    ["CCBot", "ccbot"],
    ["MistralAI-Index", "mistral-index"],
    ["DuckAssistBot", "duckassistbot"],
  ])("a genuine %s visit is verified", async (ua, feed) => {
    const ev = await see(`Mozilla/5.0 (compatible; ${ua}/1.0)`, first(feed));
    expect(ev.identity).toMatchObject({ status: "verified", edgeCheck: { method: "ip_snapshot", result: "match" }, name: ua });
  });

  it("every feed is used, present, non-empty and unambiguous", () => {
    const used = new Set(BOT_REGISTRY.map((b) => b.feedId).filter(Boolean));
    expect([...used].sort()).toEqual([...FEEDS.keys()].sort());
    expect(Object.keys(DEFAULT_IP_SNAPSHOT.feeds).sort()).toEqual([...FEEDS.keys()].sort());
    for (const [id, feed] of FEEDS) {
      const { cidrs } = DEFAULT_IP_SNAPSHOT.feeds[id]!;
      const { v4, v6 } = compileCidrs(cidrs);
      expect(v4.length + v6.length, id).toBeGreaterThan(0);
      expect(cidrs.filter((c) => !parseCidr(c)), id).toEqual([]);
      expect(feed.evidenceUrl, id).toMatch(/^https:/);
      expect(feed.completeness === "partial", id).toBe(feed.mismatchMaxAgeHours === undefined);
    }
  });

  it("Google's list for customer apps never proves Google, and neither does Google's own for their programs", async () => {
    expect([...FEEDS.values()].some((f) => f.url.endsWith("/user-triggered-fetchers.json"))).toBe(false);
    for (const ua of ["AppEngine-Google; (+http://code.google.com/appengine; appid: s~x)", "Mozilla/5.0 (compatible; Google-Apps-Script; beanserver; +https://script.google.com; id: x)", "Google-Cloud-Tasks"]) {
      const ev = await see(ua, first("google-user-triggered"));
      expect(ev.identity, ua).toMatchObject({ status: "claimed", operator: "google-cloud-customer" });
    }
  });

  it("Claude Code runs on the developer's machine and is never compared with Anthropic's list", async () => {
    const ev = await see("Claude-User (claude-code/2.1.354; +https://support.anthropic.com/)", OUTSIDE);
    expect(ev.identity).toMatchObject({ status: "claimed", name: "Claude Code", operator: "anthropic", verifiable: false, edgeCheck: { result: "not_run" } });
    expect(ev.hint).toBe("ai_user_fetch"); // Anthropic's own word for it is `Claude-User`.
  });

  it("a mail address in a User-Agent names no bot", async () => {
    const ev = await see("news-tracker/1.0 (AXIA Enterprises; axia@mail.grokbot.com)", OUTSIDE);
    expect(ev.identity).toBeNull();
    expect(matchDeclaredBot("Mozilla/5.0 (compatible; crawler@example.com)")?.name).toBe("crawler");
    for (const ua of ["GrokBot/1.0", "xAI-Grok/1.0", "Grok-DeepSearch/1.0", "Mozilla/5.0 (compatible; GrokBot/1.0; +https://x.ai/)"]) expect(matchDeclaredBot(ua)?.name, ua).toBe("GrokBot");
  });

  it("every signer has a documented Signature-Agent value, and its keys are on the same host", () => {
    expect(SIGNER_ALLOWLIST.map((s) => s.id).sort()).toEqual(["anchor-browser", "browserbase", "cloudflare-browser-run", "exa-searchbot", "exa-searchbot-images", "exa-user", "firecrawl", "google-agent", "hyperbrowser", "jina-reader", "kernel", "kernel-searchbot", "manus", "openai-chatgpt-agent", "parallel-shap-user", "parallel-shapbot", "youbot"]);
    for (const s of SIGNER_ALLOWLIST) {
      expect(s.agentUrls, s.id).toHaveLength(1);
      expect(s.directoryUrl, s.id).toBe(`${s.agentUrls[0]}/.well-known/http-message-signatures-directory`);
      expect(s.evidenceUrl, s.id).toMatch(/^https:/);
      expect(findSigner(s.agentUrls[0]!)?.id).toBe(s.id);
      // One bot has one name and one kind, whether it signs or only writes its User-Agent.
      const bot = BOT_REGISTRY.find((b) => b.name === s.name);
      if (bot) expect([s.id, s.operator, s.actor]).toEqual([s.id, bot.operator, bot.actor]);
    }
  });

  it("a demonstration key that anybody can sign with is no signer", () => {
    expect(findSigner("https://http-message-signatures-example.research.cloudflare.com")).toBeNull();
  });

  it.each([
    ["https://crawler.exa.ai", "ExaSearchBot", "exa", "ai_search_crawler"],
    ["https://images.crawler.exa.ai", "ExaSearchBot-Images", "exa", "ai_search_crawler"],
    ["https://exauser.crawler.exa.ai", "ExaUser", "exa", "ai_user_fetch"],
    ["https://shapbot.parallel.ai", "ShapBot", "parallel", "ai_search_crawler"],
    ["https://shap-user.parallel.ai", "Shap-User", "parallel", "ai_user_fetch"],
    ["https://you.com", "YouBot", "you", "ai_search_crawler"],
    ["https://r.jina.ai", "Jina Reader", "jina", "ai_user_fetch"],
    ["https://api.manus.im", "Manus", "manus", "ai_agent"],
    ["https://www.browserbase.com", "Browserbase", "browserbase", "ai_agent"],
    ["https://api.anchorbrowser.io", "Anchor Browser", "anchorbrowser", "ai_agent"],
  ])("a visit signed by %s is proven, however ordinary its User-Agent looks", async (agent, name, operator, actor) => {
    const key = await makeKey();
    const nowSec = Math.floor(FRESH / 1000);
    const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
    for (const header of [`"${agent}"`, `sig1="${agent}"`]) {
      defaultKeyStore.clear();
      await defaultKeyStore.prime(findSigner(agent)!, [key.jwk], 600_000, FRESH);
      const headers = await sign({ key, url: "https://shop.example/", agent: header, components: header[0] === '"' ? undefined : '"@authority" "signature-agent";key="sig1"', nowSec, headers: { "user-agent": chrome } });
      const { event } = await explainRequest({ method: "GET", url: "https://shop.example/", headers }, { publicHosts: ["shop.example"], nowMs: () => FRESH });
      expect((event as RequestEvent).identity, header).toMatchObject({ status: "verified", name, operator, class: actor, edgeCheck: { method: "signature" } });
    }
    defaultKeyStore.clear();
  });
});

/**
 * What the pages named as sources say, read on 2026-12-24 and kept apart from the registry. When a test
 * here fails, read the page again before you change either side.
 */
interface VendorPage {
  page: string;
  /** The address list that this page, or the operator's list file, names for these bots. */
  list: string | null;
  /**
   * Name, kind, a User-Agent, and where that text is from. `printed`: on this page or another one of the same
   * site, with a number where the page says W.X.Y.Z. `collected`: somebody else recorded it. `built`: the page
   * gives the name or less than the whole text, and the rest is ours.
   */
  bots: Array<[string, string, string, "printed" | "collected" | "built"]>;
}
const VENDOR_PAGES = JSON.parse(fs.readFileSync(new URL("./fixtures/vendor-facts.json", import.meta.url), "utf8")) as VendorPage[];
const VENDOR_BOTS = VENDOR_PAGES.flatMap(({ page, list, bots }) => bots.map(([name, actor, ua]) => ({ name, actor, ua, page, list })));

describe("the registry says what its sources say", () => {
  it.each(VENDOR_BOTS)("$name", ({ name, actor, ua, page, list }) => {
    const bot = matchDeclaredBot(ua);
    expect(bot).toMatchObject({ name, actor, source: page });
    expect(bot!.feedId ? FEEDS.get(bot!.feedId)!.url : null).toBe(list);
  });

  it("no bot is missing here, and each names its source", () => {
    const known = new Set([...VENDOR_BOTS.map((b) => b.name), "WeelkitBot"]); // Our own.
    for (const bot of BOT_REGISTRY) {
      if (!bot.robotsOnly) expect(known, bot.name).toContain(bot.name);
      expect(bot.source, bot.name).toMatch(/^https:\/\/[^/]+\.[^/]+\//);
    }
  });

  it("Google's crawlers are compared with the list of their own group", () => {
    const group = (list: string) => VENDOR_BOTS.filter((b) => b.list?.endsWith(list)).map((b) => b.name);
    expect(group("/special-crawlers.json")).toEqual(expect.arrayContaining(["Storebot-Google", "AdsBot-Google", "Mediapartners-Google", "Google-Safety"]));
    expect(group("/user-triggered-fetchers-google.json")).toEqual(expect.arrayContaining(["APIs-Google", "FeedFetcher-Google", "Google-Read-Aloud", "Google-Site-Verification"]));
    expect(group("/common-crawlers.json")).toEqual(expect.arrayContaining(["Googlebot", "GoogleOther", "Google-InspectionTool", "Google-CloudVertexBot"]));
  });

  it("only these are called training crawlers, because their operators say that they are", () => {
    expect(BOT_REGISTRY.filter((b) => b.actor === "ai_training_crawler").map((b) => b.name).sort()).toEqual(
      ["AI2Bot", "Amazonbot", "Applebot-Extended", "CCBot", "ClaudeBot", "CogBot", "FacebookBot", "GPTBot", "Google-Extended", "Meta-ExternalAgent", "MistralAI-Training"],
    );
  });

  it("only these lists may expose a fake, because their operators call them complete", () => {
    expect([...FEEDS].filter(([, f]) => f.completeness === "stated").map(([id]) => id).sort()).toEqual(
      ["anthropic-claude-agent", "duckassistbot", "duckduckbot", "google-agents", "parallel-shapbot", "seznambot"],
    );
    for (const [id, feed] of FEEDS) expect(["stated", "partial"], id).toContain(feed.completeness);
  });
});

describe("a service is not credited to a company that its User-Agent only mentions", () => {
  it.each([
    ["TelegramBot (like TwitterBot)", "telegram"],
    ["Feedly/1.0 (+http://www.feedly.com/fetcher.html; like FeedFetcher-Google)", "feedly"],
    ["FreshRSS/1.11.2 (Linux; https://freshrss.org) like Googlebot", "freshrss"],
    ["WhatsApp/2", "signal"],
    ["WhatsApp/2.23.20.0", "meta"],
    ["Mozilla/5.0 (compatible; adidxbot/2.0; +http://www.bing.com/bingbot.htm)", "microsoft"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0", "apple"],
  ])("%s", (ua, operator) => {
    expect(matchDeclaredBot(ua)?.operator).toBe(operator);
  });
});

describe("an agent that names itself is found, however much it looks like a browser", () => {
  const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
  const browserHeaders = { accept: "text/html", "accept-language": "en", "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-ch-ua": '"Chromium";v="143"' };
  it.each([
    [`${chrome} Agent-NovaAct/0.9`, "NovaAct", "ai_agent"],
    [`${chrome}; Manus-User/1.0`, "Manus-User", "ai_agent"],
    [`${chrome} Aider/0.86.1 +https://aider.chat/`, "Aider", "ai_agent"],
    [`${chrome}; Devin/1.0; +devin.ai`, "Devin", "ai_user_fetch"],
    [`${chrome} Browser-Use/0.9`, "Browser Use", "ai_agent"],
    [`${chrome} Skyvern/1.0`, "Skyvern", "ai_agent"],
    [`${chrome} Chrome-Lighthouse`, "PageSpeed Insights", "other_bot"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Gemini-Deep-Research; +https://gemini.google/overview/deep-research/) Chrome/135.0.0.0 Safari/537.36", "Gemini-Deep-Research", "other_bot"],
  ])("%s", async (ua, name, hint) => {
    expect(await see(ua, "203.0.113.9", FRESH, undefined, browserHeaders)).toMatchObject({ identity: { name }, hint });
  });

  it("a name nobody knows yet is kept as evidence, and accuses nobody", async () => {
    const ev = await see(`${chrome} FancyAgent/2.1`, "203.0.113.9", FRESH, undefined, browserHeaders);
    expect(ev).toMatchObject({ client: { kind: "browser", product: "FancyAgent/2" }, identity: null, hint: "browser_pending" });
    expect((await see(chrome, "203.0.113.9", FRESH, undefined, browserHeaders)).client).not.toHaveProperty("product");
  });
});

describe("a proxy's private address is not evidence", () => {
  it.each(["10.0.0.5", "127.0.0.1", "::1", "172.17.0.1", "192.168.1.1", "100.64.3.2", "169.254.1.1", "fd00::1", "fe80::1%eth0", "::ffff:10.0.0.5"])(
    "GPTBot from %s is claimed, not a spoof",
    async (ip) => {
      const ev = await see("GPTBot/1.2", ip);
      expect(ev.identity?.status).toBe("claimed");
      expect(ev.hint).toBe("ai_training_crawler");
      expect(ev.client.evidence).toContain("client_ip_not_public:weak");
    },
  );

  it("public addresses still count, including the ones next to private ranges", () => {
    for (const ip of ["9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "172.15.0.1", "172.32.0.1", "192.167.0.1", "2001:4860::1", "223.255.255.255"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
    for (const ip of ["224.0.0.1", "255.255.255.255", "0.0.0.0", "junk", ""]) expect(isPublicIp(ip), ip).toBe(false);
  });

  it("explains trustProxy once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const obs = createObserver({ env: "production", sink: { async send() {} }, nowMs: () => FRESH });
    for (let i = 0; i < 3; i++) {
      await obs.observe({
        request: { method: "GET", url: "https://shop.example/", headers: new Headers({ "user-agent": "GPTBot/1.2" }) },
        status: 200,
        platform: { platform: "node", clientIp: "10.0.0.5" },
      });
    }
    expect(warn.mock.calls.filter(([m]) => String(m).includes("trustProxy"))).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("an old list may confirm a bot but not accuse one", () => {
  it("turns a miss into unlisted once the list is older than its limit", async () => {
    for (const [ua, feed] of [["DuckDuckBot/1.1", "duckduckbot"], ["SeznamBot/4.0", "seznambot"], ["Claude-Agent/1.0", "anthropic-claude-agent"], ["compatible; Google-Agent;", "google-agents"]] as const) {
      const at = Date.parse(DEFAULT_IP_SNAPSHOT.feeds[feed]!.fetchedAt);
      const limit = FEEDS.get(feed)!.mismatchMaxAgeHours! * HOUR;
      expect((await see(ua, OUTSIDE, at + limit - 1000)).identity?.status, ua).toBe("mismatch");
      const old = await see(ua, OUTSIDE, at + limit + 1000);
      expect(old.identity?.status, ua).toBe("claimed");
      expect(old.client.evidence, ua).toContain("snapshot_stale:weak");
      expect(old.hint, ua).not.toBe("automation");
      expect((await see(ua, first(feed), at + 900 * 24 * HOUR)).identity?.status, ua).toBe("verified");
    }
  });

  it("Claude-Agent's limit is the hour Anthropic's file allows, so an npm copy never accuses it", () => {
    expect(FEEDS.get("anthropic-claude-agent")!.mismatchMaxAgeHours).toBe(1);
  });

  it("a list the operator supplies is as fresh as they say", async () => {
    const trace = await explainRequest(
      { method: "GET", url: "https://shop.example/", headers: new Headers({ "user-agent": "DuckDuckBot/1.1" }) },
      { platform: { platform: "node", clientIp: OUTSIDE }, customIpRanges: { duckduckbot: ["20.171.206.0/24"] }, nowMs: () => FRESH + 900 * 24 * HOUR },
    );
    expect(trace.event?.identity?.status).toBe("mismatch");
  });

  it("says once per list that it is too old, and what to do", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const visit = async (ua: string, clientIp: string, days: number) => {
      const obs = createObserver({ env: "production", siteSecret: SECRET, refreshAddressLists: false, sink: { async send() {} }, nowMs: () => FRESH + days * 24 * HOUR });
      await obs.observe({ request: { method: "GET", url: "https://shop.example/", headers: new Headers({ "user-agent": ua }) }, status: 200, platform: { platform: "node", clientIp } });
    };
    await visit("DuckDuckBot/1.1", OUTSIDE, 1);
    expect(warn).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) await visit("DuckDuckBot/1.1", OUTSIDE, 20);
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/"duckduckbot" is 20 days old.*no longer exposes a fake.*customIpRanges/)]);
    warn.mockClear();
    // An address that belonged to a bot a year ago may belong to anybody now. Still a match, but not in silence.
    for (let i = 0; i < 3; i++) await visit("GPTBot/1.3", first("openai-gptbot"), 365);
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/"openai-gptbot" is 365 days old.*belong to somebody else/)]);
    warn.mockRestore();
  });

  it("doctor says which lists can still expose a fake", () => {
    const fresh = checkLists(FRESH);
    expect(fresh).toMatchObject({ status: "ok", found: expect.stringMatching(/Fresh enough to expose a fake: .*duckduckbot.*\. Too old for that: none/) });
    const month = checkLists(FRESH + 30 * 24 * HOUR);
    expect(month).toMatchObject({ status: "warn", found: expect.stringMatching(/Fresh enough to expose a fake: none\. Too old for that: .*duckduckbot/), fix: expect.stringContaining("customIpRanges") });
    expect(checkLists(FRESH + 2 * HOUR).status).toBe("ok"); // Only the list that is valid for an hour has expired.
  });
});

describe("referrals", () => {
  const PAGE = "https://shop.example/";
  it("request-controlled text never reaches an object prototype", async () => {
    for (const word of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      for (const param of ["utm_source", "ref", "source"]) expect(detectAiReferral(null, `${PAGE}?${param}=${word}`), word).toBeNull();
      expect(detectAiReferral(`https://${word}/`, PAGE), word).toBeNull();
      const ev = await see("Mozilla/5.0", undefined, FRESH, `${PAGE}?ref=${word}&utm_source=${word}`);
      expect(ev.referral, word).toBeNull();
    }
  });

  it("does not count generic words, support pages or look-alike hosts", () => {
    for (const q of ["ref=you", "ref=claude", "source=gemini", "utm_source=you", "utm_source=newsletter", "ref=chatgpt.com"]) expect(detectAiReferral(null, `${PAGE}?${q}`), q).toBeNull();
    for (const host of ["help.openai.com", "platform.openai.com", "community.openai.com", "openai.com", "api-docs.deepseek.com", "chatgpt.com.evil.example", "x.ai", "www.google.com"]) {
      expect(detectAiReferral(`https://${host}/`, PAGE), host).toBeNull();
    }
  });

  it("finds current AI products, their apps and Google's UK marker", () => {
    const from = (ref: string | null, q = "") => detectAiReferral(ref, PAGE + q);
    expect(from("https://chatgpt.com/")).toEqual({ source: "chatgpt", via: "referrer" });
    expect(from("https://www.perplexity.ai/")?.source).toBe("perplexity");
    expect(from("https://labs.perplexity.ai/")?.source).toBe("perplexity");
    expect(from("https://m365.cloud.microsoft/")?.source).toBe("copilot");
    expect(from("https://edgeservices.bing.com/")?.source).toBe("copilot");
    expect(from("https://notebooklm.google.com/")?.source).toBe("notebooklm");
    expect(from("https://aistudio.google.com/")?.source).toBe("gemini");
    expect(from("https://grok.x.ai/")?.source).toBe("grok");
    expect(from("https://lechat.mistral.ai/")?.source).toBe("mistral");
    expect(from("https://andisearch.com/")?.source).toBe("andi");
    expect(from("https://liner.ai/")?.source).toBe("liner");
    expect(from("https://getliner.com/")?.source).toBe("liner");
    expect(from("android-app://com.openai.chatgpt/")?.source).toBe("chatgpt");
    expect(from("android-app://ai.x.grok/")?.source).toBe("grok");
    expect(from("android-app://com.deepseek.chat/")?.source).toBe("deepseek");
    expect(from(null, "?utm_source=ChatGPT.com")).toEqual({ source: "chatgpt", via: "utm" });
    expect(from(null, "?utm_source=aistudio.google.com")).toEqual({ source: "gemini", via: "utm" });
    expect(from("https://www.google.com/", "?googsrc=ai-uk")).toEqual({ source: "google_ai", via: "marker" });
  });

  it("finds Microsoft 365 Copilot on every host it answers from, and Meta's link page", () => {
    for (const host of ["cr.m365copilotapp.svc.cloud.microsoft", "eu-2.m365copilotapp.svc.cloud.microsoft", "m365copilotapp.svc.cloud.microsoft"]) {
      expect(detectAiReferral(`https://${host}/`, PAGE), host).toEqual({ source: "copilot", via: "referrer" });
    }
    expect(detectAiReferral("https://l.meta.ai/", PAGE)?.source).toBe("meta");
    for (const host of ["m365copilotapp.svc.cloud.microsoft.evil.example", "xm365copilotapp.svc.cloud.microsoft", "svc.cloud.microsoft", "teams.svc.cloud.microsoft", "docs.meta.ai", "evil.chatgpt.com.example"]) {
      expect(detectAiReferral(`https://${host}/`, PAGE), host).toBeNull();
    }
  });

  it("reads the tag of Copilot, which has a question mark in the middle", () => {
    expect(detectAiReferral(null, `${PAGE}?utm_source=copilot.com?form=MA13FW`)).toEqual({ source: "copilot", via: "utm" });
    expect(detectAiReferral(null, `${PAGE}?utm_source=newsletter?copilot.com`)).toBeNull();
  });

  it("an advertisement in ChatGPT is ChatGPT, paid, whatever tag the advertiser added", () => {
    const from = (ref: string | null, q: string) => detectAiReferral(ref, PAGE + q);
    const ad = { source: "chatgpt", via: "marker", paid: true };
    expect(from(null, "?oppref=abc123")).toEqual(ad);
    expect(from(null, "?utm_source=autumn_sale&utm_medium=cpc&oppref=abc123")).toEqual(ad);
    expect(from(null, "?utm_source=chatgpt&oppref=abc123")).toEqual(ad);
    expect(from("https://chatgpt.com/", "?oppref=abc123")).toEqual({ source: "chatgpt", via: "referrer", paid: true });
    expect(from("https://chatgpt.com/", "")).not.toHaveProperty("paid");
    expect(from(null, "?oppref=")).toBeNull();
    // Somebody else sent the visitor, by a copied link.
    expect(from("https://www.google.com/", "?oppref=abc123")).toBeNull();
    expect(from("https://www.perplexity.ai/", "?oppref=abc123")).toEqual({ source: "perplexity", via: "referrer" });
    expect(detectAiReferral("https://shop.example/", `${PAGE}?oppref=abc123`, "shop.example")).toBeNull();
  });

  it("Google's marker counts in its app and without a referrer, and not from elsewhere", () => {
    const from = (ref: string | null, q = "?googsrc=ai-uk") => detectAiReferral(ref, PAGE + q);
    const google = { source: "google_ai", via: "marker" };
    for (const ref of [null, "https://www.google.com/", "https://www.google.co.uk/", "android-app://com.google.android.googlequicksearchbox/"]) expect(from(ref), String(ref)).toEqual(google);
    for (const ref of ["https://news.example/", "https://google.evil.example/", "android-app://com.example.reader/"]) expect(from(ref), ref).toBeNull();
    expect(from("https://www.google.com/", "?googsrc=other")).toBeNull();
  });

  it("a tag that others use too, or that came with a copied link, is no AI referral", () => {
    // `openai` marks any program built on OpenAI's API.
    for (const q of ["utm_source=openai", "utm_source=google", "utm_source=bing", "utm_source=x.com"]) expect(detectAiReferral(null, `${PAGE}?${q}`), q).toBeNull();
    for (const ref of ["https://www.google.com/", "https://www.bing.com/", "https://duckduckgo.com/", "https://mail.example/"]) {
      expect(detectAiReferral(ref, `${PAGE}?utm_source=chatgpt.com`), ref).toBeNull();
    }
    for (const ref of ["https://shop.example/", "https://www.shop.example/a"]) expect(detectAiReferral(ref, `${PAGE}?utm_source=chatgpt.com`, "shop.example"), ref).toBeNull();
  });

  it("a program that opens a tagged link was not sent by an AI answer", async () => {
    const tagged = `${PAGE}?utm_source=chatgpt.com`;
    const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
    for (const ua of ["curl/8.14.1", "python-requests/2.32.3", chrome.replace("Chrome/", "HeadlessChrome/"), "GPTBot/1.3", "LinkCheckerBot/1.0"]) {
      expect((await see(ua, undefined, FRESH, tagged)).referral, ua).toBeNull();
      expect((await see(ua, undefined, FRESH, PAGE, { referer: "https://chatgpt.com/" })).referral, ua).toBeNull();
    }
  });

  it("keeps the referral when the client kind is uncertain", async () => {
    const ev = await see("Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X)", undefined, FRESH, PAGE, { referer: "https://chatgpt.com/" });
    expect(ev.client.kind).not.toBe("browser");
    expect(ev.referral?.source).toBe("chatgpt");
  });
});

describe("programs that say what they are", () => {
  it.each([
    ["kube-probe/1.31", "monitor"],
    ["ELB-HealthChecker/2.0", "monitor"],
    ["GoogleHC/1.0", "monitor"],
    ["Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)", "monitor"],
    ["Feedly/1.0 (+http://www.feedly.com/fetcher.html)", "feed_reader"],
    ["Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", "unfurler"],
    ["facebookexternalhit/1.1", "unfurler"],
    ["Mozilla/5.0 (compatible; SomeNewCrawler/3.1; +https://new.example/bot)", "other_bot"],
    ["ExampleBot/1.0", "other_bot"],
    ["my-spider (research)", "other_bot"],
  ])("%s is %s", async (ua, actor) => {
    expect((await see(ua)).hint).toBe(actor);
  });

  it("does not mistake people's devices and apps for bots", () => {
    for (const ua of [
      "Mozilla/5.0 (Linux; Android 9; CUBOT_X19) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.88 Mobile Safari/537.36",
      "Mozilla/5.0 (Linux; Android 11; CUBOT KINGKONG 5 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 RoboticsKiosk/2.0",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [Pinterest/iOS]",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22A3354 [FBAN/FBIOS;FBAV/480.0]",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15 Ddg/18.0",
    ]) expect(matchDeclaredBot(ua), ua).toBeNull();
  });

  it("word boundaries and 'like <bot>' prevent false vendor attribution and self-named matches", () => {
    for (const ua of ["MyCoolGPTBot/1.0", "NotGooglebot/1.0", "MyTool (like Googlebot)", "CustomFetcher/1.0 (like DuckDuckBot/1.1)", "MyReader (like bingbot)"]) {
      const bot = matchDeclaredBot(ua);
      expect(bot?.operator, ua).not.toBe("openai");
      expect(bot?.operator, ua).not.toBe("google");
      expect(bot?.operator, ua).not.toBe("duckduckgo");
      expect(bot?.operator, ua).not.toBe("microsoft");
    }
    expect(matchDeclaredBot("Foo/1.0 (like Googlebot)")).toBeNull();
    expect(matchDeclaredBot("Mozilla/5.0 (compatible; Cloudflare-AutoRAG)")?.name).toBe("Cloudflare-AI-Search");
    expect(unknownProductOf("Mozilla/5.0 (Linux; Android (14; Build/1.0)) Chrome/143.0.0.0 Safari/537.36")).toBeUndefined();
  });

  it("patterns compile, are distinct, match their own name and run in linear time", () => {
    const hostile = [`${"a".repeat(60_000)}`, "bot".repeat(20_000), `${"crawler-".repeat(8_000)}x`, `${"Applebot-".repeat(7_000)}`];
    const start = performance.now();
    for (const ua of hostile) matchDeclaredBot(ua);
    expect(performance.now() - start).toBeLessThan(3000); // quadratic matching would take minutes
    const names = BOT_REGISTRY.map((b) => b.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("the bundled lists are compiled once", () => {
  it("shares one matcher between observers", () => {
    expect(createSnapshotMatcher()).toBe(createSnapshotMatcher());
    expect(createSnapshotMatcher({})).toBe(createSnapshotMatcher());
    expect(createSnapshotMatcher({ x: ["1.2.3.4"] })).not.toBe(createSnapshotMatcher());
  });
});

describe("address parsing", () => {
  it("removes ports, brackets and zones", () => {
    const cases: Array<[string, string | undefined]> = [
      ["20.171.206.9:51234", "20.171.206.9"],
      ["[2001:db8::1]:443", "2001:db8::1"],
      ["[2001:DB8::1]", "2001:db8::1"],
      ["::ffff:20.171.206.9", "20.171.206.9"],
      ["fe80::1%en0", "fe80::1"],
      ['"20.171.206.9"', "20.171.206.9"],
      ["2001:db8::1", "2001:db8::1"],
      ["unknown", undefined],
      ["1.2.3", undefined],
      ["", undefined],
    ];
    for (const [raw, want] of cases) expect(normalizeClientIp(raw), raw).toBe(want);
  });

  it("the same visitor on a new connection keeps the same key", async () => {
    const obs = createObserver({ siteSecret: "0123456789abcdef0123456789abcdef", nowMs: () => FRESH, sink: { async send() {} } });
    const key = async (clientIp: string) =>
      (await obs.observe({ request: { method: "GET", url: "https://shop.example/", headers: new Headers({ "user-agent": "Mozilla/5.0" }) }, status: 200, platform: { platform: "node", clientIp } }))?.net.visitorKey;
    expect(await key("203.0.113.9:1111")).toBeTruthy();
    expect(await key("203.0.113.9:1111")).toBe(await key("203.0.113.9:2222"));
  });

  it("an IPv4 address is the same one inside an IPv6 address, as from a NAT64 gateway", () => {
    const m = createSnapshotMatcher({ mine: ["66.249.66.0/24"] });
    for (const ip of ["66.249.66.1", "::ffff:66.249.66.1", "64:ff9b::66.249.66.1", "64:ff9b::42f9:4201"]) expect([ip, m.match(ip, "mine")]).toEqual([ip, "matched"]);
    expect(m.match("64:ff9b::1.1.1.1", "mine")).not.toBe("matched");
  });

  it("refuses ranges that would silently match everything", () => {
    for (const bad of ["1.2.3.4/", "1.2.3.4/0x8", "1.2.3.4/08", "1.2.3.4/33", "1.2.3.4/8/8", "1.2.3.4/ 8", "010.0.0.1", "::1/129", "/8", ""]) expect(parseCidr(bad), bad).toBeNull();
    expect(parseIpv4("01.2.3.4")).toBeNull();
    expect(parseCidr("0.0.0.0/0")).not.toBeNull();
    const m = createSnapshotMatcher({ mine: ["1.2.3.4/"] });
    expect(m.match("8.8.8.8", "mine")).toBe("no_feed");
  });
});

describe("registry build rules", () => {
  const sail = `
schema = "x"
[[prefix_sets]]
name = "agentic"
# exclusive=true means [things]
ipv4_prefixes = [
  "34.27.226.157",
]
ipv6_prefixes = [
]
[[services]]
name = "Claude-Agent"
exhaustive = true
prefix_sets = ["agentic"]
`;
  it("reads Anthropic's SAIL file and stops when the vendor's claim changes", () => {
    expect(parseSail(sail).services).toEqual([{ name: "Claude-Agent", exhaustive: "true", prefix_sets: ["agentic"] }]);
    const { cidrs, exhaustive } = extractPrefixes(sail, { sailService: "Claude-Agent" });
    expect(cidrs).toEqual(["34.27.226.157"]);
    expect(reviewFeed({ feed: { completeness: "stated" }, cidrs, exhaustive })).toEqual([]);
    expect(reviewFeed({ feed: { completeness: "partial" }, cidrs, exhaustive })[0]).toMatch(/exhaustive=true/);
    expect(() => extractPrefixes(sail, { sailService: "Nope" })).toThrow();

    const trickySail = `
[[prefix_sets]]
name = "agentic" # trailing comment
ipv4_prefixes = [ "34.27.226.157" ] # comment after array
[metadata]
name = "ignored"
[[services]]
name = "Claude-Agent" # keep this
exhaustive = true
prefix_sets = ["agentic"]
`;
    expect(extractPrefixes(trickySail, { sailService: "Claude-Agent" })).toEqual({ cidrs: ["34.27.226.157"], exhaustive: true });
  });

  it("reads a plain text list", () => {
    expect(extractPrefixes("# LinkupBot\n203.0.113.7/32\n\n 2001:db8::/64 # new\n203.0.113.7/32\n", { format: "text" }).cidrs).toEqual(["2001:db8::/64", "203.0.113.7"]);
  });

  it("stops on lists that could make an ordinary visitor pass as a bot", () => {
    const feed = { completeness: "partial" };
    for (const inside of ["0.0.0.0/24", "10.1.0.0/16", "192.168.1.0/24", "172.16.0.0/16", "127.0.0.1/32", "100.64.0.0/16", "169.254.1.0/24", "224.0.0.0/24", "fc00::/48", "fd00::/48", "fe80::/64", "ff00::/32", "::1", "::ffff:10.0.0.5", "64:ff9b::1.2.3.4"]) {
      expect(reviewFeed({ feed, cidrs: ["8.8.8.0/24", inside] })[0], inside).toMatch(/not a public range/);
    }
    // The whole internet in pieces that each look modest.
    const pieces = Array.from({ length: 512 }, (_, i) => `${20 + (i >> 8)}.${i & 255}.0.0/16`);
    expect(reviewFeed({ feed, cidrs: pieces }).join()).toMatch(/covers 33554432 addresses/);
    for (const [id, f] of FEEDS) expect(reviewFeed({ feed: { ...f, completeness: "partial" }, cidrs: DEFAULT_IP_SNAPSHOT.feeds[id]!.cidrs }), id).toEqual([]);
  });

  it("stops on empty, malformed, very wide or sharply smaller lists", () => {
    const feed = { completeness: "partial" };
    const old = Array.from({ length: 20 }, (_, i) => `1.1.1.${i}`);
    expect(reviewFeed({ feed, cidrs: [] })).toHaveLength(1);
    expect(reviewFeed({ feed, cidrs: ["<html>"] })[0]).toMatch(/not an address/);
    expect(reviewFeed({ feed, cidrs: ["0.0.0.0/0"] })[0]).toMatch(/wide/);
    expect(reviewFeed({ feed, cidrs: old.slice(0, 5), oldCidrs: old })[0]).toMatch(/shrank/);
    expect(reviewFeed({ feed, cidrs: ["1.1.1.1"], oldCidrs: old.slice(0, 4) })[0]).toMatch(/shrank/);
    expect(reviewFeed({ feed, cidrs: old.slice(0, 5), oldCidrs: old, allowShrink: true })).toEqual([]);
  });
});

describe("the daily refresh", () => {
  const registry = { feeds: { a: { url: "https://a.example/a.json", completeness: "partial" }, b: { url: "https://b.example/b.json", completeness: "partial" }, c: { url: "https://c.example/c.json", completeness: "partial" } } };
  const list = (...cidrs: string[]) => JSON.stringify({ prefixes: cidrs.map((ipv4Prefix) => ({ ipv4Prefix })) });
  const YESTERDAY = "2026-12-23T05:23:00.000Z";
  const now = new Date("2026-12-24T05:23:00.000Z");
  const previous = { generatedAt: YESTERDAY, feeds: Object.fromEntries(["a", "b", "c"].map((id, i) => [id, { fetchedAt: YESTERDAY, cidrs: [`20.0.${i}.0/24`] }])) };
  const answers = (over: Record<string, () => Response> = {}) =>
    vi.fn(async (url: string, _init?: RequestInit) => {
      const id = new URL(url).hostname[0]!;
      return over[id]?.() ?? new Response(list(`20.0.${"abc".indexOf(id)}.0/24`));
    });

  it("one broken vendor does not cost the others their update", async () => {
    const fetcher = answers({ b: () => new Response("busy", { status: 503 }), c: () => new Response(list("20.0.2.0/24", "20.0.9.0/24")) });
    const { snapshot, problems, worthWriting } = await refresh({ registry, previous, fetcher, pauseMs: 0, now });
    expect(problems).toEqual(["b"]);
    expect(worthWriting).toBe(true);
    expect(snapshot.feeds.b).toEqual(previous.feeds.b); // The old copy keeps its old date, so nobody mistakes it for a new one.
    expect(snapshot.feeds.c).toEqual({ fetchedAt: now.toISOString(), cidrs: ["20.0.2.0/24", "20.0.9.0/24"] });
    expect(fetcher.mock.calls.filter(([url]) => url.includes("b.example"))).toHaveLength(3); // It was asked again first.
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
  });

  it("refuses redirected vendor feeds loudly", async () => {
    const fetcher = vi.fn(async () => new Response("", { status: 302, headers: { location: "https://evil.example/" } }));
    const { problems, report } = await refresh({ registry: { feeds: { a: registry.feeds.a } }, previous, fetcher, pauseMs: 0, now });
    expect(problems).toEqual(["a"]);
    expect(report.join("\n")).toMatch(/FAIL {2}a: HTTP 302/);
  });

  it("a list that suddenly looks wrong is kept back, too", async () => {
    const { snapshot, problems, report } = await refresh({ registry, previous, fetcher: answers({ a: () => new Response(list("0.0.0.0/0")) }), pauseMs: 0, now });
    expect(problems).toEqual(["a"]);
    expect(snapshot.feeds.a).toEqual(previous.feeds.a);
    expect(report.join("\n")).toMatch(/FAIL {2}a: suspiciously wide range/);
  });

  it("a newer date alone is no reason for a pull request, until a week has passed", async () => {
    expect((await refresh({ registry, previous, fetcher: answers(), pauseMs: 0, now })).worthWriting).toBe(false);
    const nextWeek = new Date("2026-12-31T05:23:00.000Z");
    expect((await refresh({ registry, previous, fetcher: answers(), pauseMs: 0, now: nextWeek })).worthWriting).toBe(true);
    const nothing = async () => new Response("", { status: 500 });
    expect((await refresh({ registry, previous, fetcher: nothing, pauseMs: 0, now: nextWeek })).worthWriting).toBe(false);
  });
});

describe("an accusation needs a list that is complete, fresh and covers the address family", () => {
  const V6 = "2606:4700::6810:84e5";
  const claims = [...FEEDS].flatMap(([id, feed]) => {
    const bot = BOT_REGISTRY.find((b) => b.feedId === id && !b.robotsOnly);
    const fact = bot ? VENDOR_BOTS.find((v) => v.name === bot.name) : undefined;
    return bot && fact ? [{ id, partial: feed.completeness === "partial", ua: fact.ua, v6: DEFAULT_IP_SNAPSHOT.feeds[id]!.cidrs.some((c) => c.includes(":")) }] : [];
  });

  it("partial lists never accuse, complete ones do", async () => {
    expect(claims.filter((c) => c.partial).length).toBeGreaterThan(3);
    expect(claims.filter((c) => !c.partial)).toHaveLength(6);
    for (const { id, partial, ua } of claims) expect((await see(ua, "9.9.9.9")).identity!.status, id).toBe(partial ? "claimed" : "mismatch");
    for (const ua of ["LinkupBot/1.0", "Linkup-User/1.0"]) expect((await see(ua, "9.9.9.9")).identity!.status, ua).toBe("claimed");
  });

  it("your own ranges for a partial list never accuse either", async () => {
    for (const { id, partial, ua } of claims) {
      const { event } = await explainRequest(
        { method: "GET", url: "https://shop.example/", headers: new Headers({ "user-agent": ua }) },
        { platform: { platform: "node", clientIp: "9.9.9.9" }, customIpRanges: { [id]: ["8.8.8.0/24"] }, nowMs: () => FRESH },
      );
      expect((event as RequestEvent).identity!.status, id).toBe(partial ? "claimed" : "mismatch");
    }
  });

  it("a list without IPv6 says nothing about an IPv6 address", async () => {
    const v4only = claims.filter((c) => !c.v6);
    expect(v4only.length).toBeGreaterThan(0);
    for (const { id, ua } of v4only) expect((await see(ua, V6)).identity, id).toMatchObject({ status: "claimed", edgeCheck: { result: "no_coverage" } });
  });
});

describe("only a proven channel may verify a bot or accuse one", () => {
  const ask = async (edge: object) =>
    ((await explainRequest({ method: "GET", url: "https://shop.example/", headers: new Headers({ "user-agent": "x" }) }, { platform: { platform: "generic", edge } as never })).event as RequestEvent).identity?.status;
  it.each(["none", "source_ip", "platform_header"])("%s does not", async (channel) => {
    for (const status of ["verified", "impersonation"]) expect(await ask({ platform: "cloudflare", channel, bot: { status, name: "Googlebot" } })).toBeUndefined();
  });
  it.each(["in_process", "mtls", "attested_header", "private_network", "shared_secret"])("%s does", async (channel) => {
    expect(await ask({ platform: "cloudflare", channel, bot: { status: "verified", name: "Googlebot" } })).toBe("verified");
  });
});

describe("your own signers", () => {
  it("are found however their address is written, or by directory URL", () => {
    const signer = (url: string) => ({ name: "Own", agentUrls: [url], directoryUrl: "https://keys.example/.well-known/http-message-signatures-directory", kidMode: "thumbprint" }) as never;
    for (const url of ["https://agent.example", "https://agent.example/", "https://AGENT.example/"]) expect(findSigner("https://agent.example", [signer(url)]), url).toMatchObject({ name: "Own" });
    expect(findSigner("https://keys.example/.well-known/http-message-signatures-directory", [signer("https://agent.example")])).toMatchObject({ name: "Own" });
    expect(findSigner("https://agent.example", [signer("https://agent.example.evil/"), signer("not an address")])).toBeNull();
  });

  it("resolves platform names and Cloudflare BotBase categories", () => {
    for (const name of ["chatgpt-operator", "chatgpt agent", "chatgpt-agent", "Browserbase", "Manus", "Anchor Browser"]) {
      expect(findByPlatformName(name)?.actor, name).toBe("ai_agent");
    }
    expect(mapVerifiedCategory("training")).toBe("ai_training_crawler");
    expect(mapVerifiedCategory("transact")).toBe("ai_agent");
    expect(mapVerifiedCategory("social / link preview")).toBe("unfurler");
    expect(mapVerifiedCategory("feed fetching")).toBe("feed_reader");
    expect(mapVerifiedCategory("monitoring & operations")).toBe("monitor");
    expect(mapVerifiedCategory("search")).toBe("search_crawler");
  });
});
