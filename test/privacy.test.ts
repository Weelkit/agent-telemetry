/** What leaves the process. */

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createObserver, DEFAULT_IP_SNAPSHOT, readMcp, type RequestEvent } from "./helpers/internal";
import { redactPath } from "../src/redact";
import { NAVIGATION, SECRET, snapshot } from "./helpers/http";
import { makeKey, sign } from "./helpers/sign";

const NOW = Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) + 60_000;
const observer = (o = {}) => createObserver({ siteSecret: SECRET, publicHosts: ["shop.example"], nowMs: () => NOW, sink: { async send() {} }, ...o });
const see = async (headers: HeadersInit, o: { path?: string; clientIp?: string; options?: object } = {}) =>
  (await observer(o.options).observe({
    request: { method: "GET", url: `https://shop.example${o.path ?? "/"}`, headers: new Headers(headers) },
    status: 200, contentType: "text/html", platform: { platform: "node", clientIp: o.clientIp },
  })) as RequestEvent;

describe("addresses", () => {
  const IP = "198.51.100.77";
  it.each([
    ["a visitor", NAVIGATION],
    ["a link preview, which may run on somebody's phone", { "user-agent": "WhatsApp/2.23.20.0 A" }],
    ["an agent on somebody's laptop", { "user-agent": "Claude-User (claude-code/2.1.354; +https://support.anthropic.com/)" }],
    ["a bot nobody can check", { "user-agent": "SomeNewBot/1.0" }],
    ["a script", { "user-agent": "curl/8.14.1" }],
    ["an unknown signer", { "signature-agent": '"https://unknown.example"' }],
  ])("are not sent for %s", async (_who, headers) => {
    const ev = await see(headers, { clientIp: IP });
    expect(JSON.stringify(ev)).not.toContain(IP);
  });

  it("are sent for a crawler whose vendor publishes a list, and only when public and proven", async () => {
    const bot = { "user-agent": "GPTBot/1.2" };
    expect((await see(bot, { clientIp: IP })).net.ip).toBe(IP);
    expect((await see(bot, { clientIp: "10.0.0.5" })).net.ip).toBeUndefined();
  });

  it("are never repeated inside the platform's own facts", async () => {
    const ev = (await observer().observe({
      request: { method: "GET", url: "https://shop.example/", headers: new Headers(NAVIGATION) }, status: 200, contentType: "text/html",
      platform: { platform: "cloudflare", clientIp: IP, edge: { platform: "cloudflare", channel: "in_process", clientIp: IP } },
    }))!;
    expect(JSON.stringify(ev)).not.toContain(IP);
  });
});

describe("signed requests", () => {
  it("cookies, credentials and queries covered by a signature stay here", async () => {
    const key = await makeKey();
    const headers = await sign({
      key, url: "https://shop.example/account?token=QUERYSECRET", nowSec: NOW / 1000,
      components: '"@authority" "signature-agent" "cookie" "authorization" "@query" "@target-uri"',
      headers: { cookie: "sid=COOKIESECRET", authorization: "Bearer AUTHSECRET" },
    });
    const ev = (await observer({ fetchKeyDirectory: async () => new Response("", { status: 503 }) }).observe({
      request: { method: "GET", url: "https://shop.example/account?token=QUERYSECRET", headers }, status: 200, platform: { platform: "node" },
    }))!;
    expect(ev.signature).not.toBeNull();
    expect(JSON.stringify(ev)).not.toMatch(/SECRET/);
  });
});

describe("paths", () => {
  it.each([
    ["/reset/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c/jane@example.com", "/reset/:token/:email"],
    ["/u/jane%40example.com/orders", "/u/:email/orders"],
    // Found by scripts/redteam.mjs: a broken escape elsewhere, and an address encoded twice.
    ["/u/jane%40example.com%zz/orders", "/u/:email/orders"],
    ["/u/%zz-jane%40example.com/orders", "/u/:email/orders"],
    ["/u/jane%2540example.com/orders", "/u/:email/orders"],
    ["/u/jane%40@example.com/orders", "/u/:email/orders"],
    ["/go/x%2F0123456789abcdef0123456789abcdef", "/go/:token"],
    ["/100%25-wool", "/100%25-wool"],
    ["/verify/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-DEF_123", "/verify/:token"],
    ["/orders/3f2504e0-4f89-41d3-9a0c-0305e82c3301", "/orders/:id"],
    ["/invite/Zk3pQ9xW-7LmB2vN4_tR8yH", "/invite/:token"],
    ["/invoices/3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", "/invoices/:id.pdf"],
    ["/reset/inv_3f2504e0-4f89-41d3-9a0c-0305e82c3301", "/reset/inv_:id"],
    ["/activate/ABCDE-FGHJK-MNPQR-STVWX-YZ234", "/activate/:token"],
    ["/verify/839201746583920174658392", "/verify/:token"],
    ["/reset/qzxkvjwpmgthbrndlcfsyqzx", "/reset/:token"],
    ["/go/tag%3A9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c", "/go/:token"],
    ["/go/prefix%209f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c", "/go/:token"],
  ])("%s becomes %s", (path, want) => expect(redactPath(path)).toBe(want));

  it.each([
    "/blog/how-to-choose-a-content-management-system-in-2026",
    "/products/iphone-15-pro-max-256gb-natural-titanium",
    "/products/iphone15promax256gb",
    "/docs/v1.24.3/kubernetes-api/workload-resources",
    "/p/a16z-podcast-episode-1204",
    "/blog/How-To-Install-Node-24-On-Ubuntu-26-04",
    "/p/SamsungGalaxyS25Ultra-512GB-TitaniumBlack",
    "/blog/TheUltimateGuideToSEOIn2026",
    "/@jane/posts",
    "/orders/1234567890123456789",
    "/isbn/978-3-16-148410-0",
    "/2026/12/24/news",
    "/blog/donaudampfschifffahrtsgesellschaft",
    "/wiki/Node.js",
    "/ja/%E3%83%96%E3%83%AD%E3%82%B0",
    "/%E0%A4%A",
  ])("%s stays readable", (path) => expect(redactPath(path)).toBe(path));

  it("finds nearly every random token, whatever its format", () => {
    const formats: Array<[string, () => string, number]> = [
      ["128-bit base64url", () => randomBytes(16).toString("base64url"), 0.03],
      ["256-bit base64url", () => randomBytes(32).toString("base64url"), 0.01],
      ["128-bit hex", () => randomBytes(16).toString("hex"), 0],
      ["24 small letters and digits", () => Array.from(randomBytes(24), (b) => (b % 36).toString(36)).join(""), 0.12],
    ];
    for (const [name, make, limit] of formats) {
      const missed = Array.from({ length: 3000 }, make).filter((t) => redactPath(`/x/${t}`) !== "/x/:token");
      expect(missed.length / 3000, `${name}, for example ${missed[0]}`).toBeLessThanOrEqual(limit);
    }
  });

  it("a long path that almost holds an email takes no longer than others", () => {
    // 4 KB cost 26 ms, enough to keep a server busy with 40 requests a second.
    const path = `/${"a".repeat(4000)}@`;
    const once = () => { const t = performance.now(); redactPath(path); return performance.now() - t; };
    expect(Math.min(...Array.from({ length: 5 }, once))).toBeLessThan(5);
  });

  it("the operator's own rule runs last, and a broken one withholds the path", async () => {
    const own = (redact: (p: string) => string) => see(NAVIGATION, { path: "/customer/acme/x", options: { redactPath: redact } }).then((e) => e.request.path);
    expect(await own((p) => p.replace(/^\/customer\/[^/]+/, "/customer/:name"))).toBe("/customer/:name/x");
    expect(await own(() => { throw new Error("oops"); })).toBe("/:redacted");
    expect(await own(() => undefined as unknown as string)).toBe("/:redacted");
  });

  it("the same rules apply to what the browser reports", async () => {
    const page = await observer().observePage({
      body: snapshot({ p: "/reset/jane@example.com" }),
      request: { method: "POST", url: "https://shop.example/_a/e", headers: new Headers() },
      platform: { platform: "node" },
    });
    expect(page!.page.path).toBe("/reset/:email");
  });

  it("queries are never recorded", async () => {
    expect(JSON.stringify(await see({ "user-agent": "GPTBot/1.2", referer: "https://chatgpt.com/c/PRIVATE" }, { path: "/a?email=PRIVATE" }))).not.toContain("PRIVATE");
  });
});

describe("browsers", () => {
  it("are reported by family and major version only", async () => {
    const ev = await see(NAVIGATION, { clientIp: "203.0.113.9" });
    expect(ev.client).toMatchObject({ kind: "browser", browser: { family: "chrome", major: 143 } });
    expect(ev.client.ua).toBeUndefined();
    expect((await see({ "user-agent": "curl/8.14.1" })).client.ua).toBe("curl/8.14.1");
  });

  it("the full User-Agent is sent only for programs, never next to a person's visitor key", async () => {
    const people = [
      "Lynx/2.8.8pre.3 libwww-FM/2.14 SSL-MM/1.4.1 OpenSSL/1.0.1e",
      "Mozilla/5.0 (X11; FreeBSD amd64) AppleWebKit/605.1.15 (KHTML, like Gecko) VeryRareBrowser/3.2.1 Safari/605.1.15",
      "Mozilla/5.0 (Linux; Android 6.0; Acme Rare Phone X17 Build/ABC123) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/54.0.2840.85 Mobile Safari/537.36",
    ];
    for (const ua of people) {
      const ev = await see({ "user-agent": ua, accept: "text/html" }, { clientIp: "203.0.113.9" });
      expect(ev.client.kind, ua).toBe("unknown");
      expect(ev.net.visitorKey, ua).toBeTruthy();
      expect(ev.client, ua).not.toHaveProperty("ua");
      expect(JSON.stringify(ev), ua).not.toMatch(/X17|ABC123|2840|3\.2\.1|OpenSSL/);
    }
    expect((await see({ "user-agent": people[2]!, accept: "text/html" })).client.browser).toEqual({ family: "chrome", major: 54 });
    expect((await see({ "user-agent": "GPTBot/1.3" })).client.ua).toBe("GPTBot/1.3");
  });

  it("emails and tokens inside a program's User-Agent are removed", async () => {
    const ua = "ResearchBot/1.0 (jane.doe@university.example; key 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c)";
    const { client } = await see({ "user-agent": ua });
    expect(client.ua).toMatch(/^ResearchBot\/1\.0/);
    expect(client.ua).not.toMatch(/jane|university|9f8a7b/);
  });

  it("never leaks client.ua when a browser sends a claimed or mismatched bot User-Agent", async () => {
    for (const botUa of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 GPTBot/1.2",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 DuckDuckBot/1.1",
    ]) {
      const ev = await see({ ...NAVIGATION, "user-agent": botUa }, { clientIp: "203.0.113.9" });
      expect(ev.client.kind).toBe("browser");
      expect(ev.client.ua).toBeUndefined();
    }
  });

  it("readMcp redacts secrets before truncating long method or tool names", () => {
    const mcp = readMcp({
      method: `${"tools/".padEnd(60, "x")}jane@example.com`,
      params: { name: `${"find_".padEnd(125, "a")}jane.doe@company.example` },
    });
    expect(mcp?.method).toContain(":email");
    expect(mcp?.method).not.toContain("jane");
    expect(mcp?.tool).toContain(":email");
    expect(mcp?.tool).not.toContain("jane");
  });

  it("the TLS fingerprint of a person's browser is not sent, that of a program is", async () => {
    const edge = { platform: "cloudflare", channel: "in_process", ja4: "t13d1516h2_8daaf6152771_02713d6af862" } as const;
    const visit = async (headers: Record<string, string>) =>
      (await observer().observe({ request: { method: "GET", url: "https://shop.example/", headers: new Headers(headers) }, status: 200, contentType: "text/html", platform: { platform: "cloudflare", edge } })) as RequestEvent;
    expect(JSON.stringify(await visit(NAVIGATION))).not.toContain("t13d1516");
    expect(JSON.stringify(await visit({ "user-agent": "Mozilla/5.0 (X11; Linux) Rare/1.0", accept: "text/html" }))).not.toContain("t13d1516");
    expect((await visit({ "user-agent": "curl/8.14.1" })).platform).toMatchObject({ ja4: edge.ja4 });
  });
});
