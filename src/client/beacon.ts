/**
 * The browser script. Reports that a page was shown, for about how long, how far it was scrolled, and
 * whether anybody used it. No cookies, storage, coordinates, fingerprinting or DOM text, and never which
 * input device was used, because that would reveal assistive technology.
 *
 * It sends a cumulative snapshot after one second on screen, at the first input, and whenever the page is
 * hidden. So a view is known while it lasts, and also where a browser says nothing when a tab is closed.
 * Each snapshot repeats the same page id with a higher sequence number: a receiver keeps the newest, counts
 * pages and not snapshots, and a lost request costs little.
 *
 * A view is a page that was loaded, brought back by the back button, or opened inside a single-page app
 * under a new path. A new query or `#hash` alone is not.
 */

export interface BeaconOptions {
  /** Where snapshots are posted. Default: "/_a/e". */
  endpoint?: string;
}

/** What the script posts. Short names keep it small; the server turns it into a `PageEvent`. */
export interface BeaconPayload {
  v: 2;
  /** Sequence number. */
  q: number;
  /** Page instance id. */
  n: string;
  /** Path without query. */
  p: string;
  /** How the page was reached. */
  y: string;
  /** Visible milliseconds, bucketed. */
  vis: number;
  /** Scroll depth, bucketed. */
  sd: number;
  /** 1 after any trusted input. */
  li: 0 | 1;
  /** Bit 0: `navigator.webdriver`. Bit 1: headless brand. */
  at: number;
  /** Visit token from `Server-Timing`. */
  t?: string;
  /** 1 when the browser showed its own copy of the page. Then there is no `t`. */
  c?: 1;
  /** Referring origin: a site, this one included, or an Android app. */
  r?: string;
  /** `utm_source`, when it looks like a source name. */
  u?: string;
  /** Which vendor's own parameter the address has. Never its value. */
  m?: string;
  /** 1 inside a frame. */
  e?: 1;
  /** AI browser that names itself in Client Hints. */
  ah?: string;
}

type Nav = Navigator & { userAgentData?: unknown };
type NavEntry = PerformanceNavigationTiming & { activationStart?: number; deliveryType?: string; serverTiming?: ReadonlyArray<{ name: string; description: string }> };

export function initAgentBeacon(opts: BeaconOptions = {}): () => void {
  if (typeof document > "u") return () => {};
  const w = window as Window & typeof globalThis & { _wk?: 1 };
  if (w._wk) return () => {}; // The script tag is there twice.
  w._wk = 1;
  const d = document as Document & { prerendering?: boolean };
  const loc = location;
  const perf = performance;
  const nav = navigator as Nav;
  const endpoint = opts.endpoint || "/_a/e";
  let at = nav.webdriver ? 1 : 0;

  let token: string | undefined;
  let cached: 1 | undefined;
  let aiBrowser: string | undefined;
  // By pattern, because `new URL("android-app://com.openai.chatgpt").origin` is the text "null".
  let ref = /^[\w-]+:\/\/[^/]+/.exec(d.referrer)?.[0];
  let how = "load";

  try {
    const entry = perf.getEntriesByType("navigation")[0] as NavEntry | undefined;
    if (entry) {
      how = d.prerendering || entry.activationStart ? "prerender" : entry.type;
      token = entry.serverTiming?.find((x) => x.name === "wk")?.description;
      // A copy that this browser kept brings back the same token for as long as it is kept, like a cookie.
      if (token && (entry.deliveryType === "cache" || (entry.transferSize === 0 && entry.encodedBodySize !== 0))) {
        token = undefined;
        cached = 1;
      }
    }
    // Changing the User-Agent leaves the brands as they are.
    const brands = JSON.stringify(nav.userAgentData);
    if (/HeadlessChrome/.test(nav.userAgent + brands)) at |= 2;
    aiBrowser = /\b(comet|dia|perplexity)\b/i.exec(brands)?.[0].toLowerCase();
  } catch {}

  // A plain name only. This is where people paste email addresses by mistake.
  let utm = /[?&]utm_source=([\w.-]{1,64})(?![^&#?])/i.exec(loc.search)?.[1]!.toLowerCase();
  let marker = /[?&](googsrc=ai-uk(?=&|$)|oppref(?==[^&]))/.exec(loc.search)?.[1];
  let path!: string;
  let id!: string;
  let seq!: number;
  let last!: string;
  let shownAt!: number;
  let shown!: number;
  let depth!: number;
  let live!: 0 | 1;

  const visible = () => d.visibilityState === "visible";
  const time = () => shown + (shownAt < 0 ? 0 : perf.now() - shownAt);
  const start = () => {
    path = loc.pathname;
    id = crypto.getRandomValues(new Uint32Array(3)).join("");
    seq = shown = depth = live = 0;
    last = "";
    shownAt = visible() ? perf.now() : -1;
  };

  const send = () => {
    if (d.prerendering) return;
    const ms = time();
    // Asked only after scrolling: it can make the browser compute the layout, and the first input must not wait.
    const height = depth && d.documentElement.scrollHeight - innerHeight;
    const body: Omit<BeaconPayload, "q"> = {
      v: 2,
      n: id,
      p: path,
      y: how,
      vis: [6e5, 18e4, 6e4, 3e4, 1e4, 3e3, 1e3, 0].find((b) => ms >= b)!,
      sd: height > 0 ? Math.min(4, Math.floor(((depth + 2) / height) * 4)) * 25 : 0,
      li: live,
      at,
      t: token,
      c: cached,
      r: ref,
      u: utm,
      m: marker,
      e: w.top === w ? undefined : 1,
      ah: aiBrowser,
    };
    const facts = JSON.stringify(body);
    // Closing a tab fires both `visibilitychange` and `pagehide`; the second has nothing to add.
    if (facts === last) return;
    last = facts;
    const json = `{"q":${seq++},${facts.slice(1)}`;
    const type = "application/json";
    try {
      if (!nav.sendBeacon?.(endpoint, new Blob([json], { type }))) {
        void fetch(endpoint, { method: "POST", body: json, keepalive: true, headers: { "content-type": type } }).catch(() => {});
      }
    } catch {}
  };

  const restart = (reason: string) => {
    how = reason;
    ref = utm = marker = undefined;
    start();
  };
  const step = () => {
    if (loc.pathname !== path) {
      send();
      restart("spa");
    }
  };

  const undo: Array<() => void> = [() => delete w._wk];
  const on = (target: EventTarget, type: string, fn: (e: any) => void) => {
    const o = { passive: true, capture: true };
    target.addEventListener(type, fn, o);
    undo.push(() => target.removeEventListener(type, fn, o));
  };

  start();
  // `click` alone is what some screen readers produce. `navigator.userActivation` is not asked: it is also set
  // when a program runs a script in the page.
  for (const type of ["pointerdown", "touchstart", "keydown", "wheel", "click"]) {
    on(w, type, (e: Event) => {
      if (e.isTrusted && !live) {
        live = 1;
        send();
      }
    });
  }
  on(w, "scroll", () => {
    depth = Math.max(depth, scrollY);
  });
  on(d, "visibilitychange", () => {
    if (visible()) shownAt = perf.now();
    else {
      shown = time();
      shownAt = -1;
      send();
    }
  });
  on(w, "pagehide", send);
  on(w, "pageshow", (e: PageTransitionEvent) => {
    if (e.persisted) restart("bfcache");
  });

  // Not `navigate`: that also fires for links to other pages, other sites, downloads and `mailto:`.
  const navigation = (w as { navigation?: EventTarget }).navigation;
  if (navigation) on(navigation, "currententrychange", step);
  else {
    // Safari before 26.2 and Firefox before 147 announce only the back button.
    on(w, "popstate", step);
    for (const name of ["pushState", "replaceState"] as const) {
      const original = history[name];
      const wrapped: History[typeof name] = function (this: History, ...args) {
        original.apply(this, args);
        step();
      };
      history[name] = wrapped;
      undo.push(() => {
        if (history[name] === wrapped) history[name] = original;
      });
    }
  }

  const timer = setInterval(() => {
    try {
      // With many service workers, Chrome drops what a page sends while it is being left. So send all changes at once.
      if ((!seq && time() >= 1e3) || nav.serviceWorker.controller) send();
    } catch {} // No service workers here.
  }, 1000);
  undo.push(() => clearInterval(timer));

  return () => undo.forEach((fn) => fn());
}
