/** The browser script in a hand-made window, for events a driver cannot produce. */

import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { initAgentBeacon, type BeaconPayload } from "../src/client/beacon";
import { BEACON_SCRIPT } from "../src/client/script";

interface Options {
  url?: string;
  referrer?: string;
  token?: string;
  brands?: string[];
  userAgent?: string;
  framed?: boolean;
  /** Give the page a Navigation API. */
  navigationApi?: boolean;
  /** 0 is what browsers say about a page they kept themselves, or when Timing-Allow-Origin is absent. */
  transferSize?: number;
  encodedBodySize?: number;
  deliveryType?: string;
  scriptSrc?: string;
  /** A service worker controls the page. */
  worker?: boolean;
  type?: string;
  activationStart?: number;
  prerendering?: boolean;
  /** Opened in the background. */
  hidden?: boolean;
  scrollHeight?: number;
  sendBeacon?: boolean;
}

function open(o: Options = {}) {
  const sent: BeaconPayload[] = [];
  const types: string[] = [];
  let now = 0;
  let layoutReads = 0;
  const timers = new Set<() => void>();
  const target = () => {
    const handlers = new Map<string, Set<(e: unknown) => void>>();
    return {
      addEventListener: (t: string, fn: (e: unknown) => void) => void (handlers.get(t) ?? handlers.set(t, new Set()).get(t)!).add(fn),
      removeEventListener: (t: string, fn: (e: unknown) => void) => void handlers.get(t)?.delete(fn),
      fire: (t: string, e: object = {}) => [...(handlers.get(t) ?? [])].forEach((fn) => fn({ isTrusted: true, type: t, ...e })),
      count: () => [...handlers.values()].reduce((n, s) => n + s.size, 0),
    };
  };
  const location = new URL(o.url ?? "https://shop.example/a");
  const document = Object.assign(target(), {
    visibilityState: o.hidden ? "hidden" : "visible",
    referrer: o.referrer ?? "",
    prerendering: o.prerendering ?? false,
    documentElement: { get scrollHeight() { layoutReads++; return o.scrollHeight ?? 2000; } },
    currentScript: { src: o.scriptSrc ?? "https://shop.example/_a/b.js", dataset: {} },
  });
  const activation = { hasBeenActive: false };
  const post = (_url: string, body: string) => void sent.push(JSON.parse(body) as BeaconPayload);
  const navEntry = {
    type: o.type ?? "navigate",
    activationStart: o.activationStart ?? 0,
    transferSize: o.transferSize ?? 5000,
    ...(o.encodedBodySize !== undefined ? { encodedBodySize: o.encodedBodySize } : {}),
    ...(o.deliveryType !== undefined ? { deliveryType: o.deliveryType } : {}),
    serverTiming: o.token ? [{ name: "db", description: "x" }, { name: "wk", description: o.token }] : [],
  };
  const window = Object.assign(target(), {
    document,
    location,
    innerHeight: 1000,
    scrollY: 0,
    performance: {
      now: () => now,
      getEntriesByType: () => [navEntry],
    },
    navigator: {
      userAgent: o.userAgent ?? "Mozilla/5.0",
      userActivation: activation,
      serviceWorker: { controller: o.worker ? {} : null },
      userAgentData: o.brands ? { brands: o.brands.map((brand) => ({ brand })) } : undefined,
      ...(o.sendBeacon === false ? {} : { sendBeacon: (url: string, blob: { text: string; type: string }) => (types.push(blob.type), post(url, blob.text), true) }),
    },
    fetch: (url: string, init: { body: string; headers: Record<string, string> }) => (types.push(init.headers["content-type"]!), post(url, init.body), Promise.resolve()),
    Blob: class { text: string; type: string; constructor(parts: string[], opt: { type: string }) { this.text = parts.join(""); this.type = opt.type; } },
    history: {
      pushState(_s: unknown, _t: string, url: string) { location.href = new URL(url, location.href).href; },
      replaceState(_s: unknown, _t: string, url: string) { location.href = new URL(url, location.href).href; },
    },
    setInterval: (fn: () => void) => (timers.add(fn), fn),
    clearInterval: (fn: () => void) => void timers.delete(fn),
    navigation: o.navigationApi === false ? undefined : target(),
    crypto, URL, btoa, top: undefined as unknown, window: undefined as unknown, self: undefined as unknown,
  });
  window.window = window;
  window.top = o.framed ? {} : window;
  vm.runInNewContext(BEACON_SCRIPT, window);
  return {
    sent, types, window, document, location, activation,
    /** The last snapshot of each view, which is all that counts. */
    latest: () => [...new Map(sent.map((s) => [s.n, s])).values()],
    layoutReads: () => layoutReads,
    /** Runs the script a second time in the same page. */
    again: () => void vm.runInNewContext(BEACON_SCRIPT, window),
    tick: () => timers.forEach((fn) => fn()),
    wait: (ms: number) => void (now += ms),
    scroll: (y: number) => { window.scrollY = y; window.fire("scroll"); },
    hide: () => { document.visibilityState = "hidden"; document.fire("visibilitychange"); },
    show: () => { document.visibilityState = "visible"; document.fire("visibilitychange"); },
    close() { this.hide(); window.fire("pagehide"); },
    go(path: string) { location.href = new URL(path, location.href).href; window.navigation?.fire("currententrychange"); },
  };
}

describe("snapshots are cumulative", () => {
  it("a glance at another tab does not end the visit", () => {
    const page = open({ token: "wk2.x" });
    page.wait(400);
    page.hide();
    page.wait(60_000); // Time in the other tab does not count.
    page.show();
    page.wait(12_000);
    page.scroll(1000);
    page.window.fire("keydown");
    page.close();
    expect(page.sent).toHaveLength(2);
    const [first, second] = page.sent;
    expect(first).toMatchObject({ v: 2, q: 0, p: "/a", vis: 0, li: 0, t: "wk2.x" });
    expect(second).toMatchObject({ q: 1, n: first!.n, vis: 10_000, li: 1, sd: 100 });
  });

  it("closing a tab sends one snapshot, not one per event", () => {
    const page = open();
    page.wait(5000);
    page.close();
    expect(page.sent).toHaveLength(1);
    expect(page.types).toEqual(["application/json"]); // Astro's origin check refuses text/plain with 403.
  });
});

describe("a view is reported while it lasts", () => {
  const seen = (page: ReturnType<typeof open>) => page.sent.map((s) => [s.q, s.vis, s.li]);

  it("after one second on screen, at the first input, and when the page is left", () => {
    const page = open();
    page.wait(1000);
    page.tick();
    expect(seen(page)).toEqual([[0, 1000, 0]]);
    page.wait(1500);
    page.window.fire("pointerdown");
    expect(seen(page)).toEqual([[0, 1000, 0], [1, 1000, 1]]);
    page.wait(10 * 60_000);
    page.close();
    expect(seen(page)).toEqual([[0, 1000, 0], [1, 1000, 1], [2, 600_000, 1]]);
    expect(page.latest()).toHaveLength(1);
  });

  it("no more often than that, however long and busy the visit is", () => {
    const page = open();
    for (let s = 0; s < 600; s++) {
      page.wait(1000);
      page.tick();
      page.scroll(s * 10);
      for (const type of ["pointerdown", "click", "keydown", "wheel"]) page.window.fire(type);
    }
    expect(page.sent).toHaveLength(2);
    page.close();
    expect(page.sent).toHaveLength(3);
  });

  it("once, when it lasted less than a second", () => {
    const page = open();
    page.wait(300);
    page.close();
    expect(seen(page)).toEqual([[0, 0, 0]]);
    const busy = open();
    busy.wait(300);
    busy.window.fire("click");
    busy.close();
    expect(seen(busy)).toEqual([[0, 0, 1]]);
  });

  it("time in the background does not count towards the second", () => {
    const hidden = open();
    hidden.wait(200);
    hidden.hide(); // Reports what there was.
    for (let s = 0; s < 5; s++) { hidden.wait(1000); hidden.tick(); }
    expect(seen(hidden)).toEqual([[0, 0, 0]]);
  });

  it("a page opened in a background tab says nothing before it is looked at", () => {
    const page = open({ hidden: true });
    for (let s = 0; s < 5; s++) { page.wait(1000); page.tick(); }
    expect(page.sent).toEqual([]);
    page.show();
    page.wait(1000);
    page.tick();
    expect(seen(page)).toEqual([[0, 1000, 0]]);
  });

  it("each route of a single-page app on its own", () => {
    const page = open();
    for (const path of ["/b", "/c"]) {
      page.wait(1000);
      page.tick();
      page.go(path);
    }
    page.tick(); // Just opened.
    expect(page.sent.map((s) => [s.p, s.q, s.vis])).toEqual([["/a", 0, 1000], ["/b", 0, 1000]]);
    page.wait(1000);
    page.tick();
    page.close();
    expect(page.sent.map((s) => [s.p, s.q, s.vis])).toEqual([["/a", 0, 1000], ["/b", 0, 1000], ["/c", 0, 1000]]);
  });

  it("a page being prerendered does not count its time or its input", () => {
    const page = open({ prerendering: true, hidden: true });
    for (let s = 0; s < 3; s++) { page.wait(1000); page.tick(); }
    expect(page.sent).toEqual([]);
  });

  it("the first input costs the page no layout", () => {
    const page = open();
    page.wait(1000);
    page.tick();
    page.window.fire("pointerdown");
    expect(page.sent).toHaveLength(2);
    expect(page.layoutReads()).toBe(0);
  });
});

describe("only pages that were shown are reported", () => {
  it("a click on a link, a download or mailto: is not a page view", () => {
    const page = open();
    for (const url of ["https://shop.example/b", "https://other.example/x", "https://shop.example/file.csv", "mailto:a@b.example", "tel:123"]) {
      page.window.navigation!.fire("navigate", { destination: { url } });
    }
    page.wait(1000);
    page.close();
    expect(page.sent.map((s) => s.p)).toEqual(["/a"]);
  });

  it("steps inside a single-page app are, each with its own facts", () => {
    const page = open({ url: "https://shop.example/a?utm_source=chatgpt.com", referrer: "https://chatgpt.com/", token: "wk2.x" });
    page.window.fire("click");
    page.wait(3000);
    page.go("/b");
    page.go("/b?tab=2"); // Same page.
    page.wait(1000);
    page.go("/c");
    page.close();
    expect(page.latest().map((s) => [s.p, s.y, s.vis, s.li, s.u, s.r])).toEqual([
      ["/a", "navigate", 3000, 1, "chatgpt.com", "https://chatgpt.com"],
      ["/b", "spa", 1000, 0, undefined, undefined],
      ["/c", "spa", 0, 0, undefined, undefined],
    ]);
    expect(new Set(page.sent.map((s) => s.n)).size).toBe(3);
  });

  it("without the Navigation API, pushState and the back button are still seen", () => {
    const page = open({ navigationApi: false });
    page.window.history.pushState(null, "", "/b");
    page.window.history.replaceState(null, "", "/b?tab=2"); // Same page.
    page.location.href = "https://shop.example/a";
    page.window.fire("popstate");
    page.close();
    expect(page.sent.map((s) => s.p)).toEqual(["/a", "/b", "/a"]);
  });

  it("a page restored by the back button is a new view", () => {
    const page = open({ referrer: "https://chatgpt.com/" });
    page.close();
    page.window.fire("pageshow", { persisted: false });
    page.document.visibilityState = "visible";
    page.window.fire("pageshow", { persisted: true });
    page.wait(1000);
    page.close();
    expect(page.sent.map((s) => [s.y, s.r])).toEqual([["navigate", "https://chatgpt.com"], ["bfcache", undefined]]);
    expect(page.sent[0]!.n).not.toBe(page.sent[1]!.n);
  });

  it("a prerendered page reports nothing until it is opened", () => {
    const page = open({ prerendering: true });
    page.document.visibilityState = "hidden";
    page.window.fire("pagehide");
    expect(page.sent).toEqual([]);
    page.document.prerendering = false;
    page.show();
    page.wait(3000);
    page.close();
    expect(page.sent).toMatchObject([{ y: "prerender" }]);
  });
});

describe("every kind of input counts, and which one is not reported", () => {
  it.each(["pointerdown", "touchstart", "keydown", "wheel", "click"])("%s", (type) => {
    const page = open();
    page.window.fire(type);
    page.close();
    expect(page.sent[0]!.li).toBe(1);
    expect(JSON.stringify(page.sent)).not.toContain(type);
  });

  it("the browser's own activation flag does not, because a program that runs a script in the page sets it too", () => {
    const page = open();
    page.activation.hasBeenActive = true;
    page.go("/b");
    page.close();
    expect(page.sent.map((s) => s.li)).toEqual([0, 0]);
  });

  it("events made by a script do not count", () => {
    const page = open();
    for (const type of ["click", "keydown", "wheel"]) page.window.fire(type, { isTrusted: false });
    page.close();
    expect(page.sent[0]!.li).toBe(0);
  });
});

describe("a visit token is not a cookie", () => {
  it("a page that the browser kept itself sends no token, because the same one would come back for as long as it is kept", () => {
    for (const opts of [
      { token: "wk2.x", transferSize: 0 },
      { token: "wk2.x", transferSize: 0, encodedBodySize: 1200 },
      { token: "wk2.x", transferSize: 500, deliveryType: "cache" },
    ] satisfies Options[]) {
      const page = open(opts);
      page.close();
      expect(page.sent[0], JSON.stringify(opts)).toMatchObject({ p: "/a", c: 1 });
      expect(page.sent[0], JSON.stringify(opts)).not.toHaveProperty("t");
    }
  });

  it("privacy-zeroed timing (transferSize=0 and encodedBodySize=0) keeps the visit token", () => {
    const page = open({ token: "wk2.x", transferSize: 0, encodedBodySize: 0 });
    page.close();
    expect(page.sent[0]).toMatchObject({ t: "wk2.x" });
    expect(page.sent[0]).not.toHaveProperty("c");
  });

  it("a page from the network, or a browser that does not say, does", () => {
    for (const transferSize of [300, 90_000]) {
      const page = open({ token: "wk2.x", transferSize });
      page.close();
      expect(page.sent[0]).toMatchObject({ t: "wk2.x" });
      expect(page.sent[0]).not.toHaveProperty("c");
    }
  });
});

describe("behind a service worker", () => {
  it("changes are sent while the page is open, because what is sent on leaving can be lost", () => {
    const page = open({ worker: true });
    page.wait(1000);
    page.tick();
    page.tick(); // Nothing changed.
    page.window.fire("keydown");
    page.tick();
    expect(page.sent.map((s) => [s.q, s.vis, s.li])).toEqual([[0, 1000, 0], [1, 1000, 1]]);
    expect(new Set(page.sent.map((s) => s.n)).size).toBe(1);
  });

  it("without one, later changes wait until the page is left", () => {
    const page = open();
    page.window.fire("click");
    for (const seconds of [1, 5, 30]) {
      page.wait(seconds * 1000);
      page.tick();
    }
    expect(page.sent.map((s) => [s.q, s.vis, s.li])).toEqual([[0, 0, 1]]);
    page.close();
    expect(page.sent.map((s) => [s.q, s.vis, s.li])).toEqual([[0, 0, 1], [1, 30_000, 1]]);
  });
});

describe("smaller facts", () => {
  it("the script tag may be there twice", () => {
    for (const navigationApi of [true, false]) {
      const page = open({ navigationApi });
      page.again();
      page.window.history.pushState(null, "", "/b");
      page.window.navigation?.fire("currententrychange");
      page.close();
      expect(page.sent.map((s) => s.p)).toEqual(["/a", "/b"]);
    }
  });

  it("a strange utm_source never stops the script and is never repeated", () => {
    const utm = (q: string) => { const p = open({ url: `https://shop.example/a?${q}` }); p.close(); return p.sent[0]!.u; };
    expect(utm("utm_source=100%")).toBeUndefined();
    expect(utm("utm_source=jane@example.com")).toBeUndefined();
    expect(utm("utm_source=%6A%61%6E%65")).toBeUndefined();
    expect(utm(`utm_source=${"a".repeat(65)}`)).toBeUndefined();
    expect(utm("x=1&utm_source=ChatGPT.com&y=2")).toBe("chatgpt.com");
  });

  it("says which site or Android app sent the visitor, and nothing but its origin", () => {
    const from = (referrer: string) => { const p = open({ referrer }); p.close(); return p.sent[0]!.r; };
    expect(from("https://chatgpt.com/c/secret-conversation?x=1#y")).toBe("https://chatgpt.com");
    expect(from("http://localhost:3000/a")).toBe("http://localhost:3000");
    expect(from("android-app://com.openai.chatgpt/")).toBe("android-app://com.openai.chatgpt");
    expect(from("android-app://com.google.android.gm/https/mail.google.com/x")).toBe("android-app://com.google.android.gm");
    expect(from("https://shop.example/cart?x=1")).toBe("https://shop.example"); // The server knows that this is its own.
    expect(from("")).toBeUndefined();
    expect(from("about:srcdoc")).toBeUndefined();
  });

  it("the markers of ChatGPT ads and of Google's AI answers are passed on as fixed words, without their value", () => {
    const see = (q: string) => { const p = open({ url: `https://shop.example/a?${q}` }); p.close(); return p.sent[0]!; };
    expect(see("utm_source=sale&oppref=gAAAAABsecret-click-id")).toMatchObject({ u: "sale", m: "oppref" });
    expect(JSON.stringify(see("oppref=gAAAAABsecret-click-id"))).not.toContain("gAAAAAB");
    expect(see("googsrc=ai-uk&x=1").m).toBe("googsrc=ai-uk");
    for (const q of ["oppref=", "xoppref=1", "googsrc=other", "googsrc=ai-ukraine", "x=oppref"]) expect(see(q), q).not.toHaveProperty("m");
  });

  it("the tag of Copilot, which has a question mark in the middle", () => {
    const p = open({ url: "https://shop.example/a?utm_source=copilot.com?form=MA13FW" });
    p.close();
    expect(p.sent[0]!.u).toBe("copilot.com");
  });

  it("only the page that was opened has a source, not the steps after it", () => {
    const page = open({ url: "https://shop.example/a?oppref=x&utm_source=sale", referrer: "https://chatgpt.com/" });
    page.go("/b?oppref=x");
    page.close();
    expect(page.latest().map((s) => [s.r, s.u, s.m])).toEqual([["https://chatgpt.com", "sale", "oppref"], [undefined, undefined, undefined]]);
  });

  it("frames are marked, and only whole brand names match", () => {
    const see = (o: Options) => { const p = open(o); p.close(); return p.sent[0]!; };
    expect(see({ framed: true }).e).toBe(1);
    expect(see({}).e).toBeUndefined();
    expect(see({ brands: ["Nvidia Shield", "Media Browser"] }).ah).toBeUndefined();
    expect(see({ brands: ["Chromium", "Dia"] }).ah).toBe("dia");
  });

  it("a headless browser says so in its User-Agent or among its brands", () => {
    const at = (o: Options) => { const p = open(o); p.close(); return p.sent[0]!.at; };
    expect(at({ userAgent: "Mozilla/5.0 HeadlessChrome/143.0.0.0" })).toBe(2);
    // The brands stay when somebody changes the User-Agent.
    expect(at({ userAgent: "Mozilla/5.0 Chrome/143.0.0.0", brands: ["Chromium", "HeadlessChrome"] })).toBe(2);
    expect(at({ userAgent: "Mozilla/5.0 Chrome/143.0.0.0", brands: ["Chromium", "Google Chrome"] })).toBe(0);
    expect(at({})).toBe(0);
  });

  it("scrolling reads no layout, only sending does", () => {
    const page = open({ scrollHeight: 5000 });
    for (let y = 0; y <= 2100; y += 10) page.scroll(y);
    expect(page.layoutReads()).toBe(0);
    page.close();
    expect(page.sent[0]!.sd).toBe(50);
  });

  it("scroll depth is given in quarters, and only once somebody has scrolled", () => {
    const depth = (y: number, scrollHeight: number) => { const p = open({ scrollHeight }); if (y) p.scroll(y); p.close(); return p.sent[0]!.sd; };
    expect([0, 990, 1000, 2000, 3999, 5000].map((y) => depth(y, 5000))).toEqual([0, 0, 25, 50, 100, 100]);
    expect(depth(0, 900)).toBe(0); // Shorter than the window: nothing to scroll.
    expect(depth(5, 900)).toBe(0);
  });

  it("a page id is random, and one that the server accepts", () => {
    const ids = Array.from({ length: 200 }, () => { const p = open(); p.close(); return p.sent[0]!.n; });
    expect(new Set(ids).size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{6,32}$/);
  });

  it("falls back to fetch where sendBeacon is missing", () => {
    const page = open({ sendBeacon: false });
    page.close();
    expect(page.sent).toHaveLength(1);
    expect(page.types).toEqual(["application/json"]);
  });

  it("global.ts strips trailing slash on script.src and cleanup does not clobber newer history wrappers", () => {
    const urls: string[] = [];
    const page = open({ scriptSrc: "https://shop.example/docs/_a/b.js/" });
    page.window.navigator.sendBeacon = (url: string) => (urls.push(url), true);
    page.close();
    expect(urls).toEqual(["/docs/_a/e"]);

    // When another script wraps history.pushState after initAgentBeacon, undo() preserves it.
    const originalPush = () => {};
    const appWrapper = () => {};
    const hist = { pushState: originalPush, replaceState: () => {} };
    const win = {
      document: { visibilityState: "visible", referrer: "", prerendering: false, addEventListener() {}, removeEventListener() {}, documentElement: { scrollHeight: 1000 } },
      location: new URL("https://shop.example/a"),
      performance: { now: () => 0, getEntriesByType: () => [] },
      navigator: { userAgent: "Mozilla/5.0" },
      history: hist,
      addEventListener() {},
      removeEventListener() {},
      setInterval: () => 1,
      clearInterval() {},
      crypto,
      top: undefined as unknown,
    };
    win.top = win;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);
    vi.stubGlobal("location", win.location);
    vi.stubGlobal("performance", win.performance);
    vi.stubGlobal("navigator", win.navigator);
    vi.stubGlobal("history", hist);
    try {
      const undo = initAgentBeacon();
      hist.pushState = appWrapper;
      undo();
      expect(hist.pushState).toBe(appWrapper);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("contains nothing that could fingerprint, store or read content", () => {
    for (const word of ["webgl", "canvas", "cookie", "localStorage", "sessionStorage", "indexedDB", "innerText", "textContent", "clientX", "screenX", "plugins", "timezone"]) {
      expect(BEACON_SCRIPT.toLowerCase()).not.toContain(word.toLowerCase());
    }
  });
});
