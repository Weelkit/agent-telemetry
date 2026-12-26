/** What a sender can write into a request never stops the server and never counts as proof. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry as astroTelemetry, type AstroContextLike } from "../src/adapters/astro";
import { withAgentTelemetry } from "../src/adapters/cloudflare";
import { agentTelemetry as honoTelemetry } from "../src/adapters/hono";
import { createNextProxy } from "../src/adapters/next";
import { buildSignatureBase, parseSignatureInputs } from "./helpers/internal";
import type { TelemetryEvent, RequestEvent } from "../src/types";
import { startVictim, until, type Victim } from "./helpers/victim";

const GPTBOT_UA = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const GPTBOT_IP = "20.171.206.9"; // inside OpenAI's published range

function hostileHeaders(component: string, agent = "https://chatgpt.com"): Record<string, string> {
  const now = Math.floor(Date.now() / 1000);
  return {
    "signature-agent": `"${agent}"`,
    "signature-input": `sig1=("@authority" "signature-agent" ${component});created=${now};expires=${now + 60};keyid="x";tag="web-bot-auth"`,
    signature: "sig1=:AAAA:",
  };
}
const HOSTILE = ['"@status"', '"@query-param";name="a"', '"foo bar"', '"@nope"', '"x\\"y"', '"cookie";sf', '"signature-agent"'];

describe("a crafted signature cannot stop the server", () => {
  let victim: Victim | undefined;
  afterEach(() => victim?.stop());

  for (const kind of ["node", "express4", "express5", "hono"]) {
    it(`${kind}: the process survives, answers the next request and still records the event`, async () => {
      victim = await startVictim(kind);
      const url = `http://127.0.0.1:${victim.port}/`;
      for (const component of HOSTILE) {
        for (const agent of ["https://chatgpt.com", "https://unknown.example"]) {
          const res = await fetch(url, { headers: hostileHeaders(component, agent) });
          expect(res.status).toBe(200);
          await res.text();
        }
      }
      await until(() => victim!.events.length >= HOSTILE.length * 2);
      expect(victim.exited()).toBe(false);
      const next = await fetch(url);
      expect(next.status).toBe(200);
      expect(victim.events.length).toBeGreaterThanOrEqual(HOSTILE.length * 2);
    });

    it(`${kind}: an unexpected exception inside the SDK is caught, not fatal`, async () => {
      victim = await startVictim(kind, "broken-clock");
      const url = `http://127.0.0.1:${victim.port}/`;
      for (let i = 0; i < 3; i++) expect((await fetch(url)).status).toBe(200);
      const beacon = await fetch(`${url}_a/e`, { method: "POST", body: JSON.stringify({ v: 2, q: 0, n: "abcdefgh", p: "/", y: "load", vis: 0, sd: 0, li: 0, at: 0 }) });
      expect(beacon.status).toBe(204);
      await new Promise((r) => setTimeout(r, 100));
      expect(victim.exited()).toBe(false);
      expect((await fetch(url)).status).toBe(200);
      expect(victim.stderr()).toContain("[agent-telemetry] internal error");
    });
  }

  it("Astro, Next, Cloudflare and Hono adapters never leave a rejected promise behind", async () => {
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opts = { nowMs: () => { throw new Error("boom"); }, sink: { async send() {} } };
    const request = () => new Request("https://a.example/", { headers: hostileHeaders('"@status"') });
    const html = () => new Response("<p>", { headers: { "content-type": "text/html" } });

    expect((await astroTelemetry(opts)({ request: request() }, async () => html())).status).toBe(200);
    expect((await createNextProxy(opts)(request())).status).toBe(200);
    expect((await withAgentTelemetry<unknown>({ fetch: html }, opts).fetch(request(), {}, undefined as never)).status).toBe(200);
    const c = { req: { raw: request() }, res: html(), env: undefined };
    await honoTelemetry(opts)(c, async () => {});
    expect(c.res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 30));
    process.off("unhandledRejection", onRejection);
    warn.mockRestore();
    expect(rejections).toEqual([]);
  });

  it("refuses unsupported, malformed, duplicate and excessive components instead of throwing", () => {
    const headers = new Headers({ "signature-agent": '"https://chatgpt.com"', cookie: "a=1" });
    const build = (list: string) => {
      const p = parseSignatureInputs(`s=(${list});tag="web-bot-auth"`)[0]!;
      return buildSignatureBase({ method: "GET", scheme: "https", authority: "a.example", target: "/x", headers }, p.components, p.signatureParams);
    };
    for (const c of HOSTILE.filter((x) => x !== '"signature-agent"')) expect(build(c), c).toMatchObject({ ok: false });
    expect(build('"@authority" "@authority"')).toMatchObject({ reason: "duplicate-component" });
    expect(build(Array.from({ length: 33 }, (_, i) => `"h${i}"`).join(" "))).toMatchObject({ reason: "too-many-components" });
    expect(build('"@authority" "signature-agent"')).toMatchObject({ ok: true });
  });
});

function collect() {
  const events: TelemetryEvent[] = [];
  return { events, sink: { async send(b: TelemetryEvent[]) { events.push(...b); } } };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("Astro 6 and 7 on Cloudflare", () => {
  /** Mirrors @astrojs/cloudflare 13+: `cfContext` without `env`, and `runtime` getters that throw. */
  function astro6Locals(waitUntil: (p: Promise<unknown>) => void): NonNullable<AstroContextLike["locals"]> {
    const removed = (name: string) => ({
      enumerable: true,
      get() {
        throw new Error(`Astro.locals.runtime.${name} has been removed in Astro v6.`);
      },
    });
    return {
      cfContext: { waitUntil },
      runtime: Object.defineProperties({}, { env: removed("env"), cf: removed("cf"), ctx: removed("ctx"), caches: removed("caches") }),
    };
  }

  it("does not touch the removed locals.runtime getters", async () => {
    const { events, sink } = collect();
    const pending: Promise<unknown>[] = [];
    const res = await astroTelemetry({ sink })(
      {
        request: new Request("https://a.example/", { headers: { "user-agent": GPTBOT_UA } }),
        clientAddress: GPTBOT_IP,
        locals: astro6Locals((p) => pending.push(p)),
      },
      async () => new Response("<h1>", { headers: { "content-type": "text/html" } }),
    );
    expect(res.status).toBe(200);
    await Promise.all(pending);
    expect((events[0] as RequestEvent).identity?.status).toBe("verified");
  });

  it("survives when only the throwing runtime object exists", async () => {
    const { runtime } = astro6Locals(() => {}) as { runtime: object };
    const res = await astroTelemetry({ sink: collect().sink })(
      { request: new Request("https://a.example/"), locals: { runtime } },
      async () => new Response("ok"),
    );
    expect(res.status).toBe(200);
  });

  it("reads settings from the explicit env option", async () => {
    const res = await astroTelemetry({ env: { WEELKIT_SITE_SECRET: "s".repeat(32) }, sink: collect().sink })(
      { request: new Request("https://a.example/"), locals: astro6Locals(() => {}) },
      async () => new Response("<h1>", { headers: { "content-type": "text/html" } }),
    );
    expect(res.headers.get("server-timing")).toMatch(/^wk;desc="wk\d\./);
  });
});

describe("Next.js trusts Vercel headers only on Vercel", () => {
  const forged = {
    "x-vercel-verified-bot": "true",
    "x-vercel-bot-status": "verified",
    "x-vercel-bot-name": "googlebot",
    "x-real-ip": GPTBOT_IP,
    "x-vercel-ip-country": "US",
  };
  async function run(opts: Parameters<typeof createNextProxy>[0], headers: Record<string, string>) {
    const { events, sink } = collect();
    await createNextProxy({ ...opts, maxBatchSize: 1, sink })(new Request("https://a.example/", { headers }));
    await settle();
    return events[0] as RequestEvent;
  }
  afterEach(() => vi.unstubAllEnvs());

  it("self-hosted: neither a forged verdict nor a forged address verifies anything", async () => {
    vi.stubEnv("VERCEL", "");
    const a = await run({}, forged);
    expect(a.identity).toBeNull();
    expect(a.platform).toBeNull();
    const b = await run({}, { ...forged, "user-agent": GPTBOT_UA });
    expect(b.identity?.status).toBe("claimed");
    expect(b.net).toEqual({});
  });

  it("on Vercel: uses x-real-ip, still ignores x-vercel-bot-* until told otherwise", async () => {
    vi.stubEnv("VERCEL", "1");
    const a = await run({}, { ...forged, "user-agent": GPTBOT_UA });
    expect(a.identity).toMatchObject({ status: "verified", edgeCheck: { method: "ip_snapshot", result: "match" }, name: "GPTBot" });
    const b = await run({}, { "x-vercel-bot-status": "verified", "x-vercel-bot-name": "googlebot" });
    expect(b.identity).toBeNull();
    const c = await run({ vercelBotHeaders: "priority_project" }, { "x-vercel-bot-status": "verified", "x-vercel-bot-name": "googlebot" });
    expect(c.identity).toMatchObject({ status: "verified", edgeCheck: { method: "platform" } });
  });

  it.each([
    // Its name, its group, and what the event says.
    ["chatgpt-operator", "ai_assistant", { name: "ChatGPT agent", operator: "openai", class: "ai_agent" }],
    ["chatgpt-agent", "ai_assistant", { name: "ChatGPT agent", operator: "openai", class: "ai_agent" }],
    ["gptbot", "ai_crawler", { name: "GPTBot", operator: "openai", class: "ai_training_crawler" }],
    ["gpt-actions", "ai_assistant", { name: "gpt-actions", class: "ai_user_fetch" }],
    ["algolia", "search_engine_crawler", { name: "algolia", class: "search_crawler" }],
    ["marfeel-preview", "preview", { name: "marfeel-preview", class: "unfurler" }],
    ["grove", "feed_fetcher", { name: "grove", class: "feed_reader" }],
    ["checkly", "monitor", { name: "Checkly", class: "monitor" }],
    ["an-agent-of-tomorrow", "agent", { name: "an-agent-of-tomorrow", class: "ai_agent" }],
    ["browserbase", "ai_crawler", { name: "Browserbase", operator: "browserbase", class: "ai_agent" }],
    // This group holds browsers for hire and search crawlers too, so an unknown bot here stays other_bot.
    ["unknowncrawler", "ai_crawler", { name: "unknowncrawler", class: "other_bot" }],
    ["paypal", "webhook", { name: "paypal", class: "other_bot" }],
  ])("a bot that Vercel verified keeps its kind: %s in %s", async (name, category, identity) => {
    vi.stubEnv("VERCEL", "1");
    const ev = await run({ vercelBotHeaders: "priority_project" }, { "x-vercel-bot-status": "verified", "x-vercel-bot-name": name, "x-vercel-bot-category": category });
    expect(ev.identity).toMatchObject({ status: "verified", ...identity });
    expect(ev.hint).toBe(identity.class);
  });

  it("self-hosted with getClientIp verifies from the address the operator vouches for", async () => {
    vi.stubEnv("VERCEL", "");
    const ev = await run({ getClientIp: () => GPTBOT_IP }, { "user-agent": GPTBOT_UA, "x-real-ip": "1.2.3.4" });
    expect(ev.identity?.status).toBe("verified");
  });
});

describe("Astro clientAddress is not proof on Node", () => {
  async function run(opts: Parameters<typeof astroTelemetry>[0]) {
    const { events, sink } = collect();
    await astroTelemetry({ ...opts, siteSecret: "s".repeat(32), maxBatchSize: 1, sink })(
      {
        request: new Request("http://a.example/", { headers: { "user-agent": GPTBOT_UA, "x-forwarded-for": GPTBOT_IP } }),
        clientAddress: GPTBOT_IP, // Astro 5 on Node copies X-Forwarded-For here
      },
      async () => new Response("ok", { headers: { "content-type": "text/html" } }),
    );
    await settle();
    return events[0] as RequestEvent;
  }
  afterEach(() => vi.unstubAllEnvs());

  it("stays claimed, and the unproven address is not sent on for the backend to 'verify'", async () => {
    vi.stubEnv("VERCEL", "");
    const ev = await run({});
    expect(ev.identity).toMatchObject({ status: "claimed", name: "GPTBot" });
    expect(ev.net.ip).toBeUndefined();
  });

  it("verifies when the operator vouches for the address, or on Vercel", async () => {
    vi.stubEnv("VERCEL", "");
    expect((await run({ trustClientAddress: true })).identity?.status).toBe("verified");
    vi.stubEnv("VERCEL", "1");
    expect((await run({})).identity?.status).toBe("verified");
  });
});
