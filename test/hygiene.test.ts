/** Which requests are recorded, and as what. */

import { describe, expect, it } from "vitest";
import { createObserver, prefersMarkdown, readMcp, type RequestEvent } from "./helpers/internal";
import { CHROME_UA, NAVIGATION } from "./helpers/http";

const see = async (path: string, o: { headers?: Record<string, string>; status?: number | null; type?: string | null; method?: string; options?: object } = {}) =>
  (await createObserver({ sink: { async send() {} }, ...o.options }).observe({
    request: { method: o.method ?? "GET", url: `https://shop.example${path}`, headers: new Headers(o.headers ?? NAVIGATION) },
    status: o.status === undefined ? 200 : o.status, contentType: o.type === undefined ? "text/html" : o.type, platform: { platform: "node" },
  })) as RequestEvent | null;
const GPTBOT = { "user-agent": "GPTBot/1.2" };

describe("the response says what it is", () => {
  it.each([
    ["/wiki/Node.js", "text/html; charset=utf-8", "html", "page"],
    ["/guide", "text/markdown", "markdown", "page"],
    ["/whitepaper", "application/pdf", "pdf", "page"],
    ["/updates", "application/rss+xml", "feed", "resource"],
    ["/robots.txt", "text/plain", "robots_txt", "resource"],
    ["/llms.txt", "text/markdown", "llms_txt", "resource"],
    ["/docs/llms.txt", "text/plain", "llms_txt", "resource"],
    ["/docs/v2/llms-full.txt", "text/markdown", "llms_txt", "resource"],
    ["/docs/about-llms.txt", "text/plain", "other", "resource"],
    ["/sitemap-posts.xml", "application/xml", "sitemap", "resource"],
    ["/sitemap.xml.gz", "application/gzip", "sitemap", "resource"],
  ])("%s as %s is %s", async (path, type, surface, outcome) => {
    expect((await see(path, { type }))!.request).toMatchObject({ surface, outcome });
  });

  it.each([
    ["/items", "application/json"], ["/export", "text/csv"], ["/photo", "image/png"], ["/app.js", null], ["/graphql", null], ["/events", "text/event-stream"],
  ])("%s as %s is not recorded for a visitor", async (path, type) => expect(await see(path, { type })).toBeNull());

  it("but it is when a named agent fetches it, or when asked for", async () => {
    expect((await see("/items", { type: "application/json", headers: GPTBOT }))!.request).toMatchObject({ surface: "api", outcome: "resource" });
    expect((await see("/export", { type: "text/csv", options: { trackApi: true } }))!.request.surface).toBe("file");
    expect(await see("/photo", { type: "image/png", headers: GPTBOT })).toBeNull();
  });
});

describe("only a page can be a view", () => {
  it.each([
    ["a redirect", { status: 302, type: null }, "redirect"],
    ["an error", { status: 404 }, "error"],
    ["a frame", { headers: { ...NAVIGATION, "sec-fetch-dest": "iframe" } }, "embedded"],
    ["a prefetch", { headers: { ...NAVIGATION, "sec-purpose": "prefetch" } }, "speculative"],
    ["a prefetch under its newer name", { headers: { ...NAVIGATION, "x-sec-purpose": "prefetch" } }, "speculative"],
    ["a prerender", { headers: { ...NAVIGATION, "sec-purpose": "prefetch;prerender" } }, "speculative"],
  ])("%s is not waiting for a person", async (_name, o, outcome) => {
    const ev = (await see("/pricing", o))!;
    expect(ev.request.outcome).toBe(outcome);
    expect(ev.hint).toBe("not_a_view");
  });

  it("a page is, whether or not its status is known yet", async () => {
    for (const status of [200, 304, null]) expect((await see("/pricing", { status }))!, String(status)).toMatchObject({ request: { outcome: "page", status }, hint: "browser_pending" });
  });

  it.each(["/.env", "/.git/config", "/app/.aws/credentials"])("%s is a scan even when a catch-all route answers 200", async (path) => {
    expect((await see(path))!.request.outcome).toBe("probe");
  });
  it("PHP pages are scans only on sites that do not have them", async () => {
    expect((await see("/wp-login.php", { status: 404 }))!.request.outcome).toBe("probe");
    expect((await see("/index.php"))!.request.outcome).toBe("page");
  });

  it("before the answer is known, an address that only scanners ask for is a scan, and a text file is a file", async () => {
    const before = async (path: string, headers = GPTBOT) => (await see(path, { status: null, type: null, headers }))!.request;
    for (const path of ["/wp-login.php", "/blog/wp-admin/setup", "/phpmyadmin", "/cgi-bin/test", "/default.aspx"]) expect(await before(path), path).toMatchObject({ outcome: "probe", status: null });
    for (const path of ["/ads.txt", "/security.txt", "/humans.txt"]) expect(await before(path), path).toMatchObject({ surface: "other", outcome: "resource", status: null });
    expect(await before("/docs/llms.txt")).toMatchObject({ surface: "llms_txt", outcome: "resource" });
    // Nobody can know yet that this page does not exist, so the status stays open.
    expect(await before("/does-not-exist")).toMatchObject({ surface: "html", outcome: "page", status: null });
    expect((await see("/blog/ads.txt-explained", { status: null, type: null }))!.request.outcome).toBe("page");
  });
});

describe("a crawler cannot hide behind one header", () => {
  it.each([
    ["/a", { "next-router-prefetch": "1" }], ["/a", { rsc: "1" }], ["/a?_rsc=x", {}], ["/a", { "sec-purpose": "prefetch" }],
    ["/a", { "sec-fetch-dest": "image" }], ["/a", { range: "bytes=5-" }],
  ])("%s with %j", async (path, extra) => {
    const ev = await see(path, { headers: { ...GPTBOT, ...extra } });
    expect(ev?.identity?.name).toBe("GPTBot");
  });
  it("a visitor's framework requests are still left out", async () => {
    expect(await see("/a", { headers: { ...NAVIGATION, rsc: "1" } })).toBeNull();
    expect(await see("/a", { headers: { ...NAVIGATION, "sec-fetch-dest": "image" } })).toBeNull();
  });
});

describe("who prefers Markdown", () => {
  it.each([
    ["text/markdown, text/html, */*", true], // Claude Code
    ["text/html, text/markdown", false],
    ["text/markdown;q=0.9, text/html;q=0.8", true],
    ["text/markdown;q=0.8, text/html", false],
    ["text/markdown;q=0, text/html", false],
    ["text/markdown", true],
    ["*/*", false],
    ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", false],
    ["", false],
  ])("%s: %s", (accept, want) => expect(prefersMarkdown(accept)).toBe(want));
});

describe("MCP", () => {
  const client = { "user-agent": "node", accept: "application/json, text/event-stream", "content-type": "application/json" };
  it("is found at any configured path and is not called automation", async () => {
    const ev = await see("/api/tools/v1", { method: "POST", headers: client, type: "text/event-stream", options: { mcpPaths: ["/api/tools"] } });
    expect(ev).toMatchObject({ request: { method: "POST", surface: "mcp", outcome: "resource" }, hint: "mcp_client" });
    expect(await see("/api/tools", { method: "POST", headers: client })).toBeNull();
    expect((await see("/mcp", { method: "POST", headers: client, type: "application/json" }))!.hint).toBe("mcp_client");
  });

  it("people who read the documentation at /mcp are readers", async () => {
    for (const path of ["/mcp", "/mcp/", "/mcp/setup", "/docs/mcp"]) {
      const ev = (await see(path, { headers: { ...NAVIGATION, "user-agent": CHROME_UA } }))!;
      expect(ev, path).toMatchObject({ request: { surface: "html", outcome: "page" }, client: { kind: "browser" }, hint: "browser_pending" });
    }
    expect((await see("/mcp", { headers: { ...GPTBOT, accept: "*/*" } }))!.hint).toBe("ai_training_crawler");
    // Next.js knows neither status nor type when its proxy runs.
    expect(await see("/mcp", { headers: { ...NAVIGATION, "user-agent": CHROME_UA }, status: null, type: null })).toMatchObject({ request: { surface: "html" }, hint: "browser_pending" });
    // A form on that page is not the protocol either.
    expect(await see("/mcp", { method: "POST", headers: { ...NAVIGATION, "user-agent": CHROME_UA } })).toBeNull();
  });

  it("the protocol's own header is enough on any path, unless a web page answers", async () => {
    const headers = { ...client, "mcp-protocol-version": "2025-11-25" };
    expect(await see("/api/agent", { method: "POST", headers, type: "application/json" })).toMatchObject({ request: { surface: "mcp" }, hint: "mcp_client" });
    expect((await see("/pricing", { headers: { ...NAVIGATION, "mcp-protocol-version": "x" } }))!.request.surface).toBe("html");
  });

  it("reads the method and tool name, also from batches, and never the arguments", () => {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { q: "PRIVATE" } } };
    expect(readMcp(JSON.stringify(call))).toEqual({ method: "tools/call", tool: "search" });
    expect(readMcp([{ id: 1, result: {} }, call, call])).toEqual({ method: "tools/call", tool: "search", batch: 3 });
    for (const junk of ["", "{", "null", "[]", null, 5, {}, "x".repeat(70_000)]) expect(readMcp(junk), String(junk).slice(0, 9)).toBeUndefined();
  });
});

describe("sampling of errors", () => {
  it("keeps named agents and says what the rate was", async () => {
    const options = { errorSampleRate: 0 };
    expect(await see("/x", { status: 404, options })).toBeNull();
    expect(await see("/x", { status: 404, options, headers: GPTBOT })).not.toBeNull();
    expect(await see("/x", { options })).not.toBeNull();
    let kept = 0;
    for (let i = 0; i < 400; i++) {
      const ev = await see("/x", { status: 500, options: { errorSampleRate: 0.5 } });
      if (ev) (kept++, expect(ev.sampleRate).toBe(0.5));
    }
    expect(kept).toBeGreaterThan(120);
    expect(kept).toBeLessThan(280);
  });
});
