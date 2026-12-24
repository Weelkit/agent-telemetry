/**
 * The browser script and the Node adapter in real browsers. Engines that are not installed are skipped;
 * CI installs all three. Playwright sets `navigator.webdriver`, so every page event says so.
 */

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, firefox, webkit, type Browser, type Page } from "playwright-core";
import { agentTelemetry } from "../src/adapters/node";
import type { PageEvent, RequestEvent } from "../src/index";
import { collect, listen, SECRET } from "./helpers/http";
import { until } from "./helpers/victim";

const page = (body: string) => `<!doctype html><title>t</title><script defer src="/_a/b.js"></script>${body}<div style="height:3000px"></div>`;
/** Never a `mailto:` or `tel:` link: clicking one opens the mail program of whoever runs the tests. */
const PAGES: Record<string, string> = {
  "/a": page('<a id=b href="/b">b</a><a id=app href="x-telemetry-test:nothing">m</a><a id=hash href="#x">h</a><a id=file href="/file.csv" download>f</a><a id=out href="http://localhost:PORT/other">o</a>'),
  "/b": page("b"),
  "/frame": page('<iframe src="/b"></iframe>'),
  "/kept": page('<a id=b href="/b">b</a>'),
  "/worker": page("<script>navigator.serviceWorker.register('/sw.js')</script>"),
};

const engines = {
  chromium: () => chromium.launch().catch(() => chromium.launch({ channel: "chrome" })),
  firefox: () => firefox.launch(),
  webkit: () => webkit.launch(),
};

for (const [name, launch] of Object.entries(engines)) {
  const browser: Browser | null = await launch().catch(() => null);
  describe.skipIf(!browser)(`${name} ${browser?.version() ?? "(not installed)"}`, () => {
    const { events, sink } = collect();
    let site: Awaited<ReturnType<typeof listen>>;
    let tab: Page;
    const views = () => events.filter((e): e is PageEvent => e.kind === "page");
    /** The last snapshot of each page instance. */
    const latest = () => [...new Map(views().map((e) => [e.page.instance, e])).values()];
    const visit = async (path: string) => {
      await tab?.goto("about:blank"); // Lets the last page of the previous test report before the count starts.
      await new Promise((r) => setTimeout(r, 100));
      await tab?.close();
      events.length = 0;
      tab = await browser!.newPage();
      await tab.goto(site.url + path);
      await tab.waitForLoadState("load");
    };
    const leave = async (count: number) => {
      await tab.goto("about:blank");
      await until(() => latest().length >= count, 3000);
      await new Promise((r) => setTimeout(r, 50));
    };

    beforeAll(async () => {
      const telemetry = agentTelemetry({ siteSecret: SECRET, maxBatchSize: 1, sink });
      const app: http.RequestListener = (req, res) =>
        telemetry(req, res, () => {
          const path = req.url!.split("?")[0]!;
          if (path === "/sw.js") return void res.setHeader("content-type", "text/javascript").end("onactivate=()=>clients.claim();onfetch=(e)=>e.respondWith(fetch(e.request))");
          if (path === "/kept") res.setHeader("cache-control", "max-age=600");
          if (path === "/file.csv") return void res.setHeader("content-type", "text/csv").end("a,b");
          res.setHeader("content-type", "text/html").end((PAGES[path] ?? page("other")).replace("PORT", String(site.port)));
        });
      site = await listen(app);
    });
    afterAll(async () => {
      await browser!.close();
      site.close();
    });

    it("one visit gives one bound page event that matches its request", async () => {
      await visit("/a?utm_source=100%");
      await tab.mouse.wheel(0, 500);
      await tab.keyboard.press("ArrowDown");
      await leave(1);
      expect(latest()).toHaveLength(1);
      const [view] = latest();
      const request = events.find((e): e is RequestEvent => e.kind === "request")!;
      expect(view).toMatchObject({ page: { path: "/a", nav: "load", interacted: true, embedded: false }, binding: { status: "ok", samePath: true } });
      expect(view!.page.automation & 1).toBe(1);
      expect(view!.binding.tokenId).toBe(request.tokenId);
      expect(view!.net.visitorKey).toBe(request.net.visitorKey);
    });

    it("following links reports the pages shown, and nothing about where else they lead", async () => {
      await visit("/a");
      await tab.click("#hash");
      await tab.click("#app", { noWaitAfter: true });
      await Promise.all([tab.waitForEvent("download").catch(() => {}), tab.click("#file", { noWaitAfter: true })]);
      await tab.click("#b");
      await tab.waitForURL("**/b");
      await leave(2);
      expect(latest().map((e) => e.page.path)).toEqual(["/a", "/b"]);
    });

    it("a link to another site reports only the page that was left", async () => {
      await visit("/a");
      await tab.click("#out");
      await tab.waitForURL("**/other");
      await until(() => views().length > 0);
      expect(views().filter((e) => e.site.startsWith("127.0.0.1")).map((e) => e.page.path)).toEqual(["/a"]);
    });

    it("single-page navigation, including back, gives one view per route", async () => {
      await visit("/a");
      await tab.evaluate(() => {
        history.pushState(null, "", "/r1");
        history.replaceState(null, "", "/r1?q=1");
        history.pushState(null, "", "/r2");
      });
      await tab.goBack();
      const expected = ["/a", "/r1", "/r2", "/r1"]; // Also in engines without the Navigation API.
      await leave(expected.length);
      expect(latest().map((e) => e.page.path)).toEqual(expected);
      expect(latest().every((e) => e.binding.status === "ok")).toBe(true);
    });

    it("hiding and returning adds to the same view", async () => {
      await visit("/a");
      const show = (state: string) =>
        tab.evaluate((s) => {
          Object.defineProperty(document, "visibilityState", { value: s, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        }, state);
      await show("hidden");
      await show("visible");
      await tab.waitForTimeout(1100);
      await show("hidden");
      await until(() => views().length >= 2);
      const seen = views().map((e) => [e.page.seq, e.page.visibleMs, e.page.instance]);
      expect(seen).toEqual([[0, 0, seen[0]![2]], [1, 1000, seen[0]![2]]]);
    });

    it("a script that a program runs in the page is not input by a person", async () => {
      await visit("/a");
      await tab.evaluate(() => document.title);
      await leave(1);
      expect(latest()[0]!.page.interacted).toBe(false);
    });

    it("a page that the browser kept is counted, without the token of its first visit", async () => {
      await visit("/kept");
      await tab.click("#b");
      await tab.waitForURL("**/b");
      await tab.evaluate(() => void (location.href = "/kept"));
      await tab.waitForURL("**/kept");
      await tab.waitForLoadState("load");
      const kept = await tab.evaluate(() => (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).transferSize === 0);
      await leave(3);
      const views = latest().filter((e) => e.page.path === "/kept");
      const reqs = events.filter((e) => e.kind === "request" && e.request.path === "/kept");
      if (name === "webkit" && reqs.length === 2) {
        // Playwright's ephemeral WebKit context does not serve max-age documents from HTTP cache;
        // verify the second navigation hit the server and got its own fresh token (never reusing visit 1's).
        expect(views.map((e) => e.binding.status)).toEqual(["ok", "ok"]);
        expect(views[0]!.binding.tokenId).toBeTruthy();
        expect(views[1]!.binding.tokenId).toBeTruthy();
        expect(views[0]!.binding.tokenId).not.toBe(views[1]!.binding.tokenId);
        return;
      }
      expect(kept).toBe(true);
      expect(views.map((e) => [e.binding.status, e.page.cached ?? false])).toEqual([["ok", false], ["absent", true]]);
      expect(reqs).toHaveLength(1);
    });

    it("behind a service worker, a view arrives while the page is still open", async () => {
      await visit("/worker");
      await tab.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await tab.waitForTimeout(1200);
      await until(() => views().length > 0, 3000);
      expect(latest()[0]).toMatchObject({ page: { path: "/worker" }, binding: { status: "ok" } });
    });

    it("a page in a frame is reported as embedded", async () => {
      await visit("/frame");
      await leave(2);
      expect(Object.fromEntries(latest().map((e) => [e.page.path, e.page.embedded]))).toEqual({ "/frame": false, "/b": true });
      expect(events.find((e) => e.kind === "request" && e.request.path === "/b")).toMatchObject({ request: { outcome: "embedded" }, hint: expect.not.stringMatching("browser_pending") });
    });
  });
}
