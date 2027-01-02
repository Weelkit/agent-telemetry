/**
 * The browser script and the Node adapter in real browsers. Engines that are not installed are skipped;
 * CI installs all three. Playwright sets `navigator.webdriver`, so every page event says so.
 */

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, firefox, webkit, type Browser, type Page } from "playwright-core";
import { agentTelemetry } from "../src/adapters/node";
import type { PageEvent, RequestEvent } from "../src/index";
import { describeVisitor, labelEvents } from "../src/labels";
import { collect, listen, SECRET } from "./helpers/http";
import { until } from "./helpers/victim";

const page = (body: string) => `<!doctype html><title>t</title><script defer src="/_a/b.js"></script>${body}<div style="height:3000px"></div>`;
/** Never a `mailto:` or `tel:` link: clicking one opens the mail program of whoever runs the tests. */
const PAGES: Record<string, string> = {
  "/a": page('<a id=b href="/b">b</a><a id=app href="x-telemetry-test:nothing">m</a><a id=hash href="#x">h</a><a id=file href="/file.csv" download>f</a><a id=out href="http://localhost:PORT/other">o</a>'),
  "/b": page('b<script>(()=>{const r=()=>document.prerendering&&fetch("/_b_prerender_ready");if(document.readyState==="complete")r();else addEventListener("load",r);})()</script>'),
  "/frame": page('<iframe src="/b"></iframe>'),
  "/kept": page('<a id=b href="/b">b</a>'),
  "/worker": page("<script>navigator.serviceWorker.register('/sw.js')</script>"),
  "/soon": page('<a id=go href="/b">b</a><script type="speculationrules">{"prerender":[{"urls":["/b"],"eagerness":"immediate"}]}</script><script>if (location.search) (async () => { while ((await (await fetch("/_wait_prerender")).text()) !== "go") await new Promise((r) => setTimeout(r, 100)); document.getElementById("go").click(); })()</script>'),
  "/hover": page('<a id=b href="/b" onmouseover="document.head.append(Object.assign(document.createElement(`link`),{rel:`prefetch`,href:`/b`}))">b</a>'),
};
/** Answers every page that these tests open. */
const pages =
  (telemetry: ReturnType<typeof agentTelemetry>, port: () => number, prerender?: { onReady(): void; canActivate(): boolean }): http.RequestListener =>
  (req, res) => {
    const path = req.url!.split("?")[0]!;
    if (path === "/_b_prerender_ready") {
      prerender?.onReady();
      res.statusCode = 204;
      res.end();
      return;
    }
    if (path === "/_wait_prerender") {
      res.setHeader("content-type", "text/plain");
      res.end(prerender?.canActivate() ? "go" : "wait");
      return;
    }
    telemetry(req, res, () => {
      if (path === "/sw.js") return void res.setHeader("content-type", "text/javascript").end("onactivate=()=>clients.claim();onfetch=(e)=>e.respondWith(fetch(e.request))");
      if (path === "/kept") res.setHeader("cache-control", "max-age=600");
      if (path === "/file.csv") return void res.setHeader("content-type", "text/csv").end("a,b");
      res.setHeader("content-type", "text/html").end((PAGES[path] ?? page("other")).replace("PORT", String(port())));
    });
  };

/** What each router does with the address when it starts, and when somebody opens `to`. */
const ROUTERS: Record<string, { start(): void; open(to: string): void }> = {
  "React Router": {
    start: () => history.replaceState({ ...history.state, idx: 0 }, ""),
    open: (to) => history.pushState({ usr: null, key: "k", idx: 1 }, "", to),
  },
  "Next.js": {
    start: () => history.replaceState({ __NA: true }, "", location.href),
    open: (to) => {
      history.pushState({ __NA: true }, "", to);
      history.replaceState({ __NA: true, tree: 1 }, "", to);
      history.replaceState({ __NA: true, tree: 2 }, "", to);
    },
  },
  Turbo: {
    start: () => history.replaceState({ turbo: { restorationIdentifier: "a" } }, "", location.href),
    open: (to) => {
      history.pushState({ turbo: { restorationIdentifier: "b" } }, "", to);
      // It replaces the body and runs the scripts in it again.
      document.body.append(Object.assign(document.createElement("script"), { src: "/_a/b.js" }));
    },
  },
  Astro: {
    start: () => history.replaceState({ index: 0, scrollX, scrollY }, ""),
    open: (to) => {
      history.replaceState({ index: 0, scrollX: 0, scrollY: 40 }, "");
      history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, "", to);
      history.replaceState({ index: 1, scrollX: 0, scrollY: 80 }, "");
    },
  },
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
      site = await listen(pages(telemetry, () => site.port));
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
      // It says webdriver, so nobody takes it for a visitor with a mouse.
      // Chromium's headless UA labels the initial HTTP request too; Firefox and WebKit reveal webdriver on the page event.
      const labels = labelEvents(events).map((l) => [l.label.label, l.label.confidence, describeVisitor(l).kind]);
      expect(labels).toEqual([
        name === "chromium" ? ["automation", "strong", "automation"] : ["unknown", "weak", "unknown"],
        ["automation", "strong", "automation"],
      ]);
    });

    it("a visitor is known while the page is still open, and so is the first input", async () => {
      await visit("/a");
      const opened = Date.now();
      await until(() => views().length > 0, 5000);
      expect(Date.now() - opened).toBeLessThan(3000); // Two seconds, and some patience with a busy computer.
      expect(views()).toMatchObject([{ page: { seq: 0, visibleMs: 1000, interacted: false }, binding: { status: "ok" } }]);
      await tab.waitForTimeout(1500);
      expect(views()).toHaveLength(1); // Nothing new, nothing sent.

      const pressed = Date.now();
      await tab.mouse.click(300, 300);
      await until(() => views().length > 1, 5000);
      expect(Date.now() - pressed).toBeLessThan(1000);
      expect(views()[1]).toMatchObject({ page: { seq: 1, interacted: true, instance: views()[0]!.page.instance } });
      await tab.mouse.click(310, 310);
      await tab.waitForTimeout(300);
      expect(views()).toHaveLength(2);
      await leave(1);
      expect(latest()).toHaveLength(1);
      expect(views().length).toBeLessThanOrEqual(3);
    });

    it("a visit of less than a second is one snapshot", async () => {
      await visit("/a");
      await leave(1);
      expect(views()).toMatchObject([{ page: { path: "/a", visibleMs: 0, interacted: false } }]);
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
      });
      await until(() => latest().length >= 1, 3000);
      await tab.evaluate(() => history.pushState(null, "", "/r2"));
      await until(() => latest().length >= 2, 3000);
      await tab.goBack();
      const expected = ["/a", "/r1", "/r2", "/r1"]; // Also in engines without the Navigation API.
      await leave(expected.length);
      expect(latest().map((e) => e.page.path)).toEqual(expected);
      expect(latest().every((e) => e.binding.status === "ok")).toBe(true);
    });

    it.each(Object.entries(ROUTERS))("one view per route with the way %s changes the address", async (_name, router) => {
      await visit("/a");
      await tab.evaluate(router.start);
      for (const to of ["/r1?tab=1", "/r2"]) {
        await tab.evaluate(router.open, to);
        await tab.waitForTimeout(100);
      }
      await tab.goBack();
      const expected = ["/a", "/r1", "/r2", "/r1"];
      await leave(expected.length);
      expect(latest().map((e) => e.page.path)).toEqual(expected);
      expect(latest().map((e) => e.page.nav)).toEqual(["load", "spa", "spa", "spa"]);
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
      await tab.mouse.click(300, 300);
      await tab.waitForTimeout(1200);
      await leave(1);
      expect(latest()).toMatchObject([{ page: { interacted: true, nav: "load" } }]);
      expect(views().map((e) => e.page.seq)).toEqual(views().map((_, i) => i)); // None lost, none twice.
    });

    it("a page in a frame is reported as embedded", async () => {
      await visit("/frame");
      await leave(2);
      expect(Object.fromEntries(latest().map((e) => [e.page.path, e.page.embedded]))).toEqual({ "/frame": false, "/b": true });
      expect(events.find((e) => e.kind === "request" && e.request.path === "/b")).toMatchObject({ request: { outcome: "embedded" }, hint: expect.not.stringMatching("browser_pending") });
    });
  });
}

/** With its window hidden but otherwise complete, unlike `chrome-headless-shell`. */
const wholeChrome = (options: Parameters<typeof chromium.launch>[0]) => chromium.launch({ ...options, channel: "chromium" }).catch(() => chromium.launch({ ...options, channel: "chrome" }));
const undriven = await wholeChrome({
  args: ["--disable-blink-features=AutomationControlled"],
  ignoreDefaultArgs: ["--enable-automation", "--disable-back-forward-cache"],
}).catch(() => null);

describe.skipIf(!undriven)("Chrome that does not say that a program drives it", () => {
  const { events, sink } = collect();
  let site: Awaited<ReturnType<typeof listen>>;
  let tab: Page;
  const views = () => [...new Map(events.filter((e): e is PageEvent => e.kind === "page").map((e) => [e.page.instance, e])).values()];
  const visit = async (path: string) => {
    events.length = 0;
    const context = await undriven!.newContext({ userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${undriven!.version().split(".")[0]}.0.0.0 Safari/537.36` });
    tab = await context.newPage();
    await tab.goto(site.url + path);
    await tab.waitForLoadState("load");
  };
  const leave = async (count: number) => {
    await tab.goto("about:blank");
    await until(() => views().length >= count, 3000);
    await new Promise((r) => setTimeout(r, 100));
    await tab.context().close();
  };

  let prerenderReady = false;
  beforeAll(async () => {
    const telemetry = agentTelemetry({ siteSecret: SECRET, maxBatchSize: 1, sink });
    site = await listen(
      pages(telemetry, () => site.port, {
        onReady: () => {
          prerenderReady = true;
        },
        canActivate: () => prerenderReady && views().length >= 1,
      }),
    );
  });
  afterAll(async () => {
    await undriven!.close();
    site.close();
  });

  /**
   * Agents that use somebody's own Chrome arrive like this. No honest sign tells them from the person at the
   * keyboard, and a dishonest one would accuse people. Do not make this test say `automation`.
   */
  it("is a browser with input, and nothing says more. This is the limit", async () => {
    await visit("/a");
    expect(await tab.evaluate(() => navigator.webdriver)).toBe(false);
    await tab.mouse.click(300, 300);
    await leave(1);
    expect(labelEvents(events).map((l) => [l.label.label, describeVisitor(l).summary])).toEqual(Array(2).fill(["browser_interactive", "Browser with input"]));
  });

  it("a page prepared in advance is no view until it is shown", async () => {
    // Chrome prepares nothing in a tab that Playwright controls, so these open without it and click by themselves.
    const control = await undriven!.newBrowserCDPSession();
    const paths = () => views().map((e) => [e.page.path, e.page.nav, e.binding.status]);
    const isPrepared = () => events.some((e) => e.kind === "request" && e.request.path === "/b" && e.request.purpose === "prerender");
    for (const [address, expected] of [
      ["/soon", [["/soon", "load", "ok"]]],
      ["/soon?open", [["/soon", "load", "ok"], ["/b", "prerender", "ok"]]],
    ] as const) {
      events.length = 0;
      prerenderReady = false;
      const { browserContextId } = await control.send("Target.createBrowserContext");
      const { targetId } = await control.send("Target.createTarget", { url: site.url + address, browserContextId });
      await control.send("Target.activateTarget", { targetId });
      await until(() => isPrepared() && views().length >= expected.length, 15000);
      await new Promise((r) => setTimeout(r, 300));
      await control.send("Target.closeTarget", { targetId });
      await new Promise((r) => setTimeout(r, 500));
      await control.send("Target.disposeBrowserContext", { browserContextId });
      expect(paths(), `${address} (prepared=${isPrepared()} ready=${prerenderReady})`).toEqual(expected);
    }
  });

  it("a page that is fetched when the mouse is over a link is one view when it is opened", async () => {
    await visit("/hover");
    await tab.hover("#b");
    await until(() => events.some((e) => e.kind === "request" && e.request.purpose === "prefetch"), 5000);
    await tab.waitForTimeout(200);
    expect(views().filter((e) => e.page.path === "/b")).toEqual([]);
    await tab.click("#b");
    await tab.waitForURL("**/b");
    await leave(2);
    expect(views().map((e) => e.page.path)).toEqual(["/hover", "/b"]);
  });

  it("the back button shows the page once more, from the browser's memory", async () => {
    await visit("/a");
    await tab.click("#b");
    await tab.waitForURL("**/b");
    await tab.evaluate(() => void setTimeout(() => history.back(), 50));
    // Playwright loses sight of a page that comes back this way. It reports itself after a second.
    await until(() => views().length >= 3, 5000);
    await tab.context().close();
    expect(views().map((e) => [e.page.path, e.page.nav])).toEqual([["/a", "load"], ["/b", "load"], ["/a", "bfcache"]]);
  });
});
