/** Vendors add addresses between two releases of this package. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressLists } from "../src/address-lists";
import { resetWarnings } from "../src/detached";
import type { ObserverOptions, RequestEvent, TrustedPlatformContext } from "../src/types";
import { CHROME_UA, SECRET, snapshot } from "./helpers/http";
import { createObserver, DEFAULT_IP_SNAPSHOT, FEEDS } from "./helpers/internal";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const AT = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt);
/** On no list. */
const NEW = "198.51.100.77";
const FAKE = "203.0.113.200";
const PERPLEXITY = "https://www.perplexity.ai/perplexity-user.json";
const DUCK = "https://duckduckgo.com/duckduckbot.json";
const SAIL = "https://claude.com/.well-known/sail";

const bundled = (id: string) => DEFAULT_IP_SNAPSHOT.feeds[id]!.cidrs;
const json = (cidrs: readonly string[]) => JSON.stringify({ prefixes: cidrs.map((c) => (c.includes(":") ? { ipv6Prefix: c } : { ipv4Prefix: c })) });
/** What the vendor publishes now: the old list and one address more. */
const grown = (id: string) => () => new Response(json([...bundled(id), NEW]));

let fetched: Array<{ url: string; init?: RequestInit }>;
let answers: Record<string, () => Response | Promise<Response>>;
const warn = vi.spyOn(console, "warn");

beforeEach(() => {
  addressLists.clear();
  resetWarnings();
  warn.mockReset();
  fetched = [];
  answers = { [PERPLEXITY]: grown("perplexity-user"), [DUCK]: grown("duckduckbot") };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    fetched.push({ url: String(url), init });
    return (answers[String(url)] ?? (() => new Response("", { status: 404 })))();
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Lets the work in the background finish. */
const settle = () => new Promise((r) => setTimeout(r, 5));

function site(opts: ObserverOptions = {}) {
  const visit = async (ua: string, clientIp: string, age: number, platform: Partial<TrustedPlatformContext> = {}) => {
    const observer = createObserver({ env: "production", siteSecret: SECRET, publicHosts: ["shop.example"], sink: { async send() {} }, ...opts, nowMs: () => AT + age });
    const event = await observer.observe({
      request: { method: "GET", url: "https://shop.example/private?mail=a@b.example", headers: new Headers({ "user-agent": ua, cookie: "session=1" }) },
      status: 200,
      contentType: "text/html",
      platform: { platform: "node", clientIp, ...platform },
    });
    return (event as RequestEvent).identity;
  };
  return { visit };
}

describe("a bot at an address that is not on the bundled list", () => {
  it("is recognised from the next visit on, once the vendor's list has it", async () => {
    const { visit } = site();
    expect(await visit("Perplexity-User/1.0", NEW, 2 * DAY)).toMatchObject({ status: "claimed", edgeCheck: { result: "no_coverage", snapshotAgeSec: 2 * 86_400 } });
    await settle();
    expect(await visit("Perplexity-User/1.0", NEW, 2 * DAY + HOUR)).toMatchObject({ status: "verified", edgeCheck: { result: "match", snapshotAgeSec: 3600 } });
    expect(await visit("Perplexity-User/1.0", bundled("perplexity-user")[0]!.split("/")[0]!, 2 * DAY + HOUR)).toMatchObject({ status: "verified" });
    expect(fetched.map((f) => f.url)).toEqual([PERPLEXITY]);
  });

  it("is no longer called a fake, and real fakes still are", async () => {
    const { visit } = site();
    expect((await visit("DuckDuckBot/1.1", NEW, 2 * DAY))?.status).toBe("mismatch");
    await settle();
    expect((await visit("DuckDuckBot/1.1", NEW, 2 * DAY + HOUR))?.status).toBe("verified");
    expect((await visit("DuckDuckBot/1.1", FAKE, 2 * DAY + HOUR))?.status).toBe("mismatch");
  });

  it("an old package exposes fakes again, without a word about its age", async () => {
    const { visit } = site();
    expect((await visit("DuckDuckBot/1.1", FAKE, 60 * DAY))?.status).toBe("claimed");
    await settle();
    expect((await visit("DuckDuckBot/1.1", FAKE, 60 * DAY + HOUR))?.status).toBe("mismatch");
    expect(warn).not.toHaveBeenCalled();
  });

  it("counts for page events, too", async () => {
    const observer = createObserver({ siteSecret: SECRET, publicHosts: ["shop.example"], sink: { async send() {} }, nowMs: () => AT + 2 * DAY });
    const post = () =>
      observer.observePage({
        body: snapshot(),
        request: { method: "POST", url: "https://shop.example/_a/e", headers: new Headers({ "user-agent": `${CHROME_UA} Perplexity-User/1.0`, origin: "https://shop.example", "sec-fetch-site": "same-origin" }) },
        platform: { platform: "node", clientIp: NEW },
      });
    expect((await post())?.identity?.status).toBe("claimed");
    await settle();
    expect((await post())?.identity?.status).toBe("verified");
  });

  it("one document with several lists renews them all with one request", async () => {
    const section = (name: string, id: string) => `[[prefix_sets]]\nname = "${name}"\nipv4_prefixes = [\n${[...bundled(id).filter((c) => !c.includes(":")), NEW].map((c) => `  "${c}",`).join("\n")}\n]\n`;
    const service = (name: string, set: string, exhaustive: boolean) => `[[services]]\nname = "${name}"\nexhaustive = ${exhaustive}\nprefix_sets = ["${set}"]\n`;
    answers[SAIL] = () =>
      new Response(
        [section("a", "anthropic-claude-agent"), section("u", "anthropic-claude-user"), section("c", "anthropic-claudebot"), service("Claude-Agent", "a", true), service("Claude-User", "u", false), service("ClaudeBot", "c", false)].join("\n"),
      );
    const { visit } = site();
    await visit("Claude-User/1.0", NEW, 2 * DAY);
    await settle();
    for (const ua of ["Claude-User/1.0", "ClaudeBot/1.0", "Claude-Agent/1.0"]) expect((await visit(ua, NEW, 2 * DAY + 1000))?.status, ua).toBe("verified");
    // Its operator allows a copy to accuse for an hour.
    expect((await visit("Claude-Agent/1.0", FAKE, 2 * DAY + 1000))?.status).toBe("mismatch");
    expect((await visit("Claude-Agent/1.0", FAKE, 2 * DAY + 2 * HOUR))?.status).toBe("claimed");
    expect(fetched.map((f) => f.url)).toEqual([SAIL]);
  });

  it("refreshes short-TTL stated feeds like Claude-Agent after 1 hour without waiting a full day", async () => {
    const section = (name: string, id: string) => `[[prefix_sets]]\nname = "${name}"\nipv4_prefixes = [\n${[...bundled(id).filter((c) => !c.includes(":")), NEW].map((c) => `  "${c}",`).join("\n")}\n]\n`;
    const service = (name: string, set: string, exhaustive: boolean) => `[[services]]\nname = "${name}"\nexhaustive = ${exhaustive}\nprefix_sets = ["${set}"]\n`;
    answers[SAIL] = () =>
      new Response(
        [section("a", "anthropic-claude-agent"), section("u", "anthropic-claude-user"), section("c", "anthropic-claudebot"), service("Claude-Agent", "a", true), service("Claude-User", "u", false), service("ClaudeBot", "c", false)].join("\n"),
      );
    const { visit } = site();
    await visit("Claude-Agent/1.0", NEW, 2 * HOUR);
    await settle();
    expect(fetched.map((f) => f.url)).toEqual([SAIL]);
    expect((await visit("Claude-Agent/1.0", NEW, 2 * HOUR + 1000))?.status).toBe("verified");
  });

  it("cancels response body on non-200 answers", async () => {
    const cancel = vi.fn(async () => {});
    answers[PERPLEXITY] = () => ({ status: 503, body: { cancel } } as unknown as Response);
    await site().visit("Perplexity-User/1.0", NEW, 2 * DAY);
    await settle();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe("what goes out", () => {
  it("is one plain request for a public file, and nothing about the visitor", async () => {
    await site().visit("Perplexity-User/1.0", NEW, 2 * DAY);
    await settle();
    expect(fetched).toHaveLength(1);
    const { url, init } = fetched[0]!;
    expect(url).toBe(FEEDS.get("perplexity-user")!.url);
    expect(init).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
    expect(init).not.toHaveProperty("body");
    expect(JSON.stringify(init)).not.toMatch(/shop\.example|198\.51|session|private/);
  });

  it("a flood of forged names causes one request per list and day", async () => {
    const { visit } = site();
    for (let i = 0; i < 300; i++) await visit("DuckDuckBot/1.1", `203.0.113.${i % 250}`, 2 * DAY + i * 60_000);
    expect(fetched.map((f) => f.url)).toEqual([DUCK]);
    await visit("DuckDuckBot/1.1", FAKE, 3 * DAY + HOUR);
    await settle();
    expect(fetched.map((f) => f.url)).toEqual([DUCK, DUCK]);
  });

  it("nothing, while there is no reason to ask", async () => {
    const { visit } = site();
    await visit("Perplexity-User/1.0", NEW, 23 * HOUR); // The copy is from today.
    await visit("Perplexity-User/1.0", bundled("perplexity-user")[0]!.split("/")[0]!, 30 * DAY); // On the list.
    await visit("Perplexity-User/1.0", "10.0.0.5", 30 * DAY); // Our own proxy.
    await visit("Perplexity-User/1.0", NEW, 30 * DAY, { clientIpUnproven: true });
    await visit(CHROME_UA, NEW, 30 * DAY);
    await visit("GrokBot/1.0", NEW, 30 * DAY); // Has no list.
    await visit("Perplexity-User/1.0", NEW, 30 * DAY, { edge: { platform: "cloudflare", channel: "in_process", bot: { status: "verified", name: "PerplexityBot" } } });
    await settle();
    expect(fetched).toEqual([]);
  });

  it("nothing at all when it is turned off", async () => {
    await site({ refreshAddressLists: false }).visit("DuckDuckBot/1.1", FAKE, 20 * DAY);
    await settle();
    expect(fetched).toEqual([]);
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/"duckduckbot" is 20 days old/)]);
  });

  it("nothing for a list that the operator supplies, and the others are renewed all the same", async () => {
    const { visit } = site({ customIpRanges: { duckduckbot: ["20.171.206.0/24"] } });
    expect((await visit("DuckDuckBot/1.1", NEW, 30 * DAY))?.status).toBe("mismatch");
    await visit("Perplexity-User/1.0", NEW, 30 * DAY);
    await settle();
    expect(fetched.map((f) => f.url)).toEqual([PERPLEXITY]);
    expect((await visit("Perplexity-User/1.0", NEW, 30 * DAY))?.status).toBe("verified");
    expect((await visit("DuckDuckBot/1.1", NEW, 30 * DAY))?.status).toBe("mismatch");
  });
});

describe("a vendor that does not answer well", () => {
  const old = bundled("perplexity-user");
  const bad: Array<[string, () => Response | Promise<Response>]> = [
    ["an error, whatever it brings along", () => new Response(json([...old, NEW]), { status: 503 })],
    ["a redirect", () => new Response(json([...old, NEW]), { status: 302, headers: { location: "https://evil.example/list.json" } })],
    ["a refused connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a web page", () => new Response("<html>Not here any more</html>")],
    ["another format", () => new Response(JSON.stringify({ ranges: [NEW] }))],
    ["an empty list", () => new Response(json([]))],
    ["the whole internet", () => new Response(json([...old, "0.0.0.0/0"]))],
    ["the whole internet in pieces", () => new Response(json([...old, ...Array.from({ length: 512 }, (_, i) => `${20 + (i >> 8)}.${i & 255}.0.0/16`)]))],
    ["private addresses", () => new Response(json([...old, "10.20.0.0/16"]))],
    ["a small rest of the list", () => new Response(json([NEW]))],
    ["more than it should", () => new Response(json([...old, NEW]).replace("{", `{"x":"${"y".repeat(300_000)}",`))],
  ];

  it.each(bad)("%s: the old copy stays, and nobody asks again that day", async (_name, answer) => {
    answers[PERPLEXITY] = answer;
    const { visit } = site();
    const known = old[0]!.split("/")[0]!;
    for (const age of [2 * DAY, 2 * DAY + HOUR, 2 * DAY + 23 * HOUR]) {
      expect((await visit("Perplexity-User/1.0", NEW, age))?.status).toBe("claimed");
      await settle();
      expect(await visit("Perplexity-User/1.0", known, age)).toMatchObject({ status: "verified", edgeCheck: { snapshotAgeSec: age / 1000 } });
    }
    expect(fetched).toHaveLength(1);
    answers[PERPLEXITY] = grown("perplexity-user");
    await visit("Perplexity-User/1.0", NEW, 3 * DAY + 1000);
    await settle();
    expect((await visit("Perplexity-User/1.0", NEW, 3 * DAY + 2000))?.status).toBe("verified");
  });

  it("a list that no longer claims to be complete exposes nobody", async () => {
    answers[SAIL] = () => new Response(`[[prefix_sets]]\nname = "a"\nipv4_prefixes = [${bundled("anthropic-claude-agent").map((c) => `"${c}"`).join(",")}]\n[[services]]\nname = "Claude-Agent"\nexhaustive = false\nprefix_sets = ["a"]\n`);
    const { visit } = site();
    await visit("Claude-Agent/1.0", FAKE, 2 * DAY);
    await settle();
    expect((await visit("Claude-Agent/1.0", FAKE, 2 * DAY + 1000))?.status).toBe("claimed");
  });

  it("says that a list is too old only if it could not be renewed", async () => {
    answers[DUCK] = () => new Response("", { status: 500 });
    const { visit } = site();
    await visit("DuckDuckBot/1.1", FAKE, 20 * DAY);
    await visit("DuckDuckBot/1.1", FAKE, 20 * DAY + 1000); // The answer may still be on its way.
    expect(warn).not.toHaveBeenCalled();
    await settle();
    await visit("DuckDuckBot/1.1", FAKE, 20 * DAY + HOUR);
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/"duckduckbot" is 20 days old.*could not be renewed/)]);
  });

  it("holds up nobody: the event is ready first, and waitUntil keeps the platform awake", async () => {
    let answer!: (r: Response) => void;
    answers[PERPLEXITY] = () => new Promise((resolve) => (answer = resolve));
    const waiting: Array<Promise<unknown>> = [];
    const { visit } = site();
    expect((await visit("Perplexity-User/1.0", NEW, 2 * DAY, { waitUntil: (p) => void waiting.push(p) }))?.status).toBe("claimed");
    expect(waiting).toHaveLength(1);
    await settle();
    answer(grown("perplexity-user")());
    await Promise.all(waiting);
    expect((await visit("Perplexity-User/1.0", NEW, 2 * DAY + 1000))?.status).toBe("verified");
  });
});
