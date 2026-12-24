/** Regression tests for the header rules. */

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cloudflareVerdict, explainRequest, matchDeclaredBot, vercelVerdict } from "./helpers/internal";
import type { EdgeVerdict, RequestEvent } from "../src/types";
// @ts-expect-error plain JavaScript module without types
import { reviewCorpus } from "../scripts/lib/corpus.mjs";

interface Row {
  id: string;
  group: string;
  provenance: "constructed" | "listed" | "captured";
  plainHttp?: boolean;
  headers: Record<string, string>;
  source: string[];
  /** Headers of a captured row that were not recorded and had to be filled in. */
  rebuilt?: string[];
  extra?: boolean;
}

/**
 * Header sets sent by browsers people use. `scripts/lib/corpus.mjs` says what each `provenance` means.
 * The set was chosen to find faults, so its error rate is not a field error rate.
 */
const people = JSON.parse(fs.readFileSync(path.resolve(__dirname, "fixtures/corpus/people.json"), "utf8")) as Row[];

const see = async (headers: HeadersInit, scheme = "https", edge?: EdgeVerdict) =>
  (await explainRequest({ method: "GET", url: `${scheme}://site.example/`, headers: new Headers(headers) }, { platform: { platform: "node", clientIp: "203.0.113.9", edge } }))
    .event as RequestEvent;

const accused = (ev: RequestEvent) =>
  ev.hint === "automation" || ev.client.kind === "http_client" || ev.client.kind === "automated_browser" || ev.identity !== null;

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const NAV = { accept: "text/html", "accept-language": "en", "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

describe("nobody's browser is called automation", () => {
  it("every row says where it comes from", () => {
    expect(people.length).toBeGreaterThanOrEqual(85); // Rows are added, not dropped.
    expect(reviewCorpus(people).problems).toEqual([]);
    const claim = (over: Partial<Row>) => reviewCorpus([{ ...people[0]!, ...over }]).problems.length;
    for (const source of ["none opened", "project default user agent, from memory", "third-party lists (reported)", ""]) {
      for (const provenance of ["constructed", "listed", "captured"] as const) expect(claim({ provenance, source: [source] }), source).toBeGreaterThan(0);
    }
  });

  it("20 real phones have a model name like a bot's, and none of them is one", () => {
    const phones = people.filter((r) => r.group === "phone whose model sounds like a bot");
    expect(phones.filter((r) => r.provenance === "listed")).toHaveLength(20);
    for (const { headers } of phones) expect(headers["user-agent"]).toMatch(/bot|spider/i);
    // The same words outside the phone's description still count.
    expect(matchDeclaredBot("Mozilla/5.0 (Linux; Android 13; Spider 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 ExampleBot/1.0")).not.toBeNull();
    expect(matchDeclaredBot("Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")?.name).toBe("Googlebot");
  });

  it("labels none of them automation", async () => {
    const wrong: string[] = [];
    const kinds: Record<string, number> = {};
    for (const row of people) {
      const ev = await see(row.headers, row.plainHttp ? "http" : "https");
      kinds[ev.client.kind] = (kinds[ev.client.kind] ?? 0) + 1;
      if (accused(ev)) wrong.push(`${row.id}: ${ev.client.kind}/${ev.hint}`);
    }
    expect(wrong).toEqual([]);
    expect(kinds.browser).toBeGreaterThanOrEqual(33); // abstaining on everything would be useless
  });

  it("still labels none when a proxy removes any combination of headers", async () => {
    const wrong: string[] = [];
    const strip = ["user-agent", "accept", "accept-language", "sec-fetch-site", "sec-fetch-dest", "sec-ch-ua"];
    for (const row of people) {
      for (let mask = 1; mask < 1 << strip.length; mask++) {
        const headers = Object.fromEntries(Object.entries(row.headers).filter(([k]) => !(mask & (1 << strip.indexOf(k))) || !strip.includes(k)));
        if (accused(await see(headers, row.plainHttp ? "http" : "https"))) wrong.push(`${row.id} without ${strip.filter((_, i) => mask & (1 << i))}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("no low score or platform class turns any of them into automation", async () => {
    const vercel = vercelVerdict(new Headers({ "x-vercel-bot-category": "automated_browser" }), true);
    for (const row of people) {
      for (const edge of [cloudflareVerdict({ botManagement: { score: 1, verifiedBot: false } }), vercel]) {
        expect(accused(await see(row.headers, row.plainHttp ? "http" : "https", edge)), row.id).toBe(false);
      }
    }
  });
});

describe("programs that identify themselves are still found", () => {
  it.each(["curl/8.14.1", "Wget/1.21.4", "python-requests/2.32.3", "python-httpx/0.27", "Go-http-client/2.0", "node", "undici", "axios/1.7.2", "okhttp/4.12", "Scrapy/2.11", "Java-http-client/21.0.2", "libwww-perl/6.77", "LWP::Simple/6.77", "HTTP-Tiny/0.088"])(
    "%s",
    async (ua) => {
      expect(await see({ "user-agent": ua, accept: "*/*" })).toMatchObject({ client: { kind: "http_client" }, hint: "automation" });
    },
  );

  it("Node's own fetch, over a real connection", async () => {
    let headers: http.IncomingHttpHeaders = {};
    const server = http.createServer((req, res) => {
      headers = req.headers;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await fetch(url);
    expect((await see(headers as Record<string, string>)).client.kind).toBe("http_client");
    await fetch(url, { headers: { "user-agent": CHROME, accept: "text/html" } });
    expect((await see(headers as Record<string, string>)).client).toMatchObject({ kind: "http_client", evidence: ["undici_fetch_headers:strong"] });
    server.close();
  });

  it("a headless brand in the user agent or in Client Hints", async () => {
    expect((await see({ ...NAV, "user-agent": CHROME.replace("Chrome/", "HeadlessChrome/") })).client.kind).toBe("automated_browser");
    expect((await see({ ...NAV, "user-agent": CHROME, "sec-ch-ua": '"HeadlessChrome";v="143"' })).client.kind).toBe("automated_browser");
  });
});

describe("a platform score is evidence, never a verdict", () => {
  it("ignores 0, which Cloudflare documents as not computed", async () => {
    const edge = cloudflareVerdict({ botManagement: { score: 0, verifiedBot: false } });
    expect(edge.automation?.score).toBeUndefined();
    const ev = await see({ ...NAV, "user-agent": CHROME }, "https", edge);
    expect(ev).toMatchObject({ client: { kind: "browser" }, hint: "browser_pending" });
    expect(ev.client.evidence).not.toContain("platform_low_bot_score:weak");
  });

  it("records 1 to 99 without changing the result", async () => {
    const ev = await see({ ...NAV, "user-agent": CHROME }, "https", cloudflareVerdict({ botManagement: { score: 2 } }));
    expect(ev).toMatchObject({ client: { kind: "browser" }, hint: "browser_pending", platform: { automation: { score: 2 } } });
    expect(ev.client.evidence).toContain("platform_low_bot_score:weak");
    for (const bad of [-1, 100, NaN, "5" as unknown as number]) expect(cloudflareVerdict({ botManagement: { score: bad } }).automation, String(bad)).toBeUndefined();
  });
});

describe("one odd header proves nothing", () => {
  it("a page loaded through the site's service worker is a browser and keeps its referral", async () => {
    for (const mode of ["navigate", "same-origin"]) {
      const ev = await see({ ...NAV, "user-agent": CHROME, "sec-fetch-site": "same-origin", "sec-fetch-mode": mode, "sec-fetch-dest": "empty", referer: "https://chatgpt.com/" });
      expect(ev, mode).toMatchObject({ client: { kind: "browser" }, hint: "browser_pending", referral: { source: "chatgpt" } });
    }
  });

  it("Chrome on iOS is not blamed for missing Client Hints", async () => {
    const row = people.find((r) => r.id === "ios17-chrome")!;
    expect((await see(row.headers)).client).toMatchObject({ kind: "browser", evidence: ["fm_navigate:strong", "al_present:weak"] });
  });
});
