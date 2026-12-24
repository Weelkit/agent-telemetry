#!/usr/bin/env node
/**
 * Hostile and odd input against the built package, then its speed.
 *
 *   node scripts/redteam.mjs                    450,000 requests with the usual seed
 *   node scripts/redteam.mjs --seed 7 --count 900000
 *
 * Every request must hold these properties:
 *   1. Nothing throws, rejects or ends the process.
 *   2. No untrusted request is ever `verified`.
 *   3. An event has a clean path, a known label, and an address only when it can be checked.
 *   4. The same request gives the same event again, apart from its id.
 *   5. A page event is bound only by a token of this site.
 *   6. However many visitors claim to be bots, a vendor is asked for its address list once a day.
 */
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createObserver } from "../dist/index.js";
import { labelEvents } from "../dist/labels.js";

/** Nothing goes out from here. Counts how often the SDK wants to renew an address list. */
const asked = new Map();
globalThis.fetch = async (url) => {
  asked.set(url, (asked.get(url) ?? 0) + 1);
  return new Response("", { status: 503 });
};

const SECRET = "redteam-secret-0123456789abcdef0123456789";
const flag = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : Number(process.argv[i + 1]);
};

/** Small, fast and the same everywhere (mulberry32). */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NOW = 1_800_000_000_000;
const SEC = NOW / 1000;
const POOL = {
  ua: ["", "curl/8.1", "GPTBot/1.3", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "ClaudeBot/1.0", "Claude-User (claude-code/2.1)", "python-requests/2.32", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", "Mozilla/5.0 HeadlessChrome/143", "Lynx/2.9", "bot", "__proto__", "constructor", "x".repeat(5000), "()".repeat(500), "(((((bot".repeat(200)],
  path: ["/", "/pricing", "//evil.example/x", "/%00", "/%zz", "/%2e%2e/%2e%2e/etc/passwd", "/..%2f", "/a;b=c", "/robots.txt", "/llms.txt", "/mcp", "/.env", "/wp-login.php", "/_a/b.js", "/_a/e", "/__proto__", "/reset/9f86d081884c7d659a2feaa0c55ad015", "/u/a%40b.example", "/u/a%2540b.example", "/u/%zz-a%40b.example", "/💥", "/" + "a/".repeat(900), "/" + "x".repeat(9000), "/a?utm_source=chatgpt.com", "/a?ref=__proto__", "/a?utm_source=%E0%A4%A", "/a?_rsc=1", "/a#b"],
  agent: ['"https://chatgpt.com"', "https://chatgpt.com", 'g="https://agent.bot.goog"', '"https://evil.example"', "(", '""', '"\\"', 'a="x";b', "?1", ":AAAA:", '"javascript:alert(1)"', '"https://chatgpt.com" , "https://chatgpt.com"'],
  component: ['"@authority"', '"@method"', '"@path"', '"@query"', '"@target-uri"', '"@status"', '"@query-param";name="a"', '"@query-param"', '"@request-target"', '"@scheme"', '"signature-agent"', '"signature-agent";key="g"', '"signature-agent";key=1', '"@authority";req', '"@authority";sf', '"@nope"', '"cookie"', '"host";bs', '"x";tr', '""', "authority", "1", "?0", ":eA==:", '"@authority" "@authority"'],
  param: [`created=${SEC}`, `created=${SEC - 100000}`, "created=-1", "created=1e9", "created=99999999999999999999", 'created="x"', `expires=${SEC + 300}`, `expires=${SEC - 9000}`, 'keyid="k1"', 'keyid=""', "keyid=k1", `keyid="${"k".repeat(400)}"`, 'tag="web-bot-auth"', 'tag="other"', "tag", 'alg="ed25519"', 'alg="none"', 'alg="hmac-sha256"', 'nonce="n"', "nonce=:AAAA:", "x", "x=1.5", "x=(1 2)", "created=1;created=2"],
  ip: ["", "20.171.206.1", "66.249.66.1", "127.0.0.1", "::1", "::ffff:66.249.66.1", "fe80::1%en0", "999.1.1.1", "1.2.3", "010.1.1.1", "2001:db8::1", "x", "1".repeat(300), "66.249.66.1, 1.1.1.1"],
  headers: ["accept", "accept-language", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site", "sec-fetch-user", "sec-ch-ua", "sec-purpose", "purpose", "x-moz", "referer", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "cf-verified-bot", "cf-bot-score", "x-vercel-verified-bot", "x-vercel-bot-name", "x-vercel-bot-status", "x-agent-verdict", "x-agent-attest", "if-none-match", "content-digest", "cookie", "authorization", "forwarded", "true-client-ip", "rsc", "next-router-prefetch"],
  value: ["", "*/*", "text/html", "text/markdown", "navigate", "document", "empty", "cors", "none", "same-origin", "cross-site", "prefetch", "prefetch;prerender", "true", "verified", "googlebot", "1", "0", "-1", "https://chatgpt.com/", "https://chat.openai.com.evil.example/", "http://[", "GPTBot", "__proto__", "{}", "eyJhIjoxfQ==", `v1;${SEC};${"0".repeat(64)}`, '"Chromium";v="143"', "en-US,en;q=0.9", "\u00ff\u00fe", ",,,,", "=;=;=", '"', "a".repeat(9000)],
  method: ["GET", "GET", "GET", "HEAD", "POST", "PUT", "OPTIONS", "PROPFIND", "get"],
  type: [null, "text/html", "text/html; charset=utf-8", "application/json", "text/markdown", "image/png", "", ";;;", "text/html\u00ff", "x".repeat(2000)],
  status: [200, 200, 200, 304, 301, 404, 403, 500, null, 0, 999, 101],
};
const HINTS = new Set(["ai_user_fetch", "ai_agent", "ai_search_crawler", "ai_training_crawler", "search_crawler", "unfurler", "monitor", "feed_reader", "other_bot", "mcp_client", "browser_pending", "not_a_view", "automation", "unknown"]);

async function fuzz({ seed, count }) {
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const some = (list, max) => Array.from({ length: Math.floor(next() * (max + 1)) }, () => pick(list));
  /** Changes a few characters, so that parsers also see nearly correct input. */
  const damage = (s) => {
    if (next() > 0.25 || s.length === 0) return s;
    const at = Math.floor(next() * s.length);
    return next() < 0.5 ? s.slice(0, at) + s.slice(at + 1) : s.slice(0, at) + String.fromCharCode(32 + Math.floor(next() * 95)) + s.slice(at);
  };
  const signedHeaders = () => {
    const label = pick(["sig1", "sig2", "a", "*", "Sig"]);
    const input = `${label}=(${some(POOL.component, 5).join(" ")});${some(POOL.param, 7).join(";")}`;
    return {
      "signature-input": damage(next() < 0.1 ? `${input}, ${input}` : input),
      "signature-agent": damage(pick(POOL.agent)),
      signature: damage(`${label}=:${pick(["AAAA", "", "A".repeat(86) + "==", "A".repeat(9000), "!!!"])}:`),
    };
  };

  const failures = new Map();
  const fail = (rule, detail) => {
    const known = failures.get(rule) ?? { count: 0, first: String(detail).slice(0, 600) };
    known.count++;
    failures.set(rule, known);
  };
  process.on("unhandledRejection", (err) => fail("unhandled rejection", err?.stack ?? err));
  process.on("uncaughtException", (err) => fail("uncaught exception", err?.stack ?? err));
  console.warn = (line) => /internal error/.test(line) && fail("internal error was reported", line);

  const own = { site: "shop.example", publicHosts: ["shop.example"], siteSecret: SECRET, env: "production", sink: { send: async () => {} }, nowMs: () => NOW, fetchKeyDirectory: async () => new Response("no", { status: 500 }) };
  const observer = createObserver(own);
  const stranger = createObserver({ ...own, siteSecret: `${SECRET}x` });
  let events = 0;
  let sample = [];
  for (let i = 0; i < count; i++) {
    const headers = new Headers();
    const set = (name, value) => {
      try {
        headers.set(name, value);
      } catch {
        // Not a possible header value.
      }
    };
    if (next() < 0.9) set("user-agent", damage(pick(POOL.ua)));
    for (const name of some(POOL.headers, 7)) set(name, damage(pick(POOL.value)));
    if (next() < 0.45) for (const [name, value] of Object.entries(signedHeaders())) if (next() < 0.95) set(name, value);
    const target = damage(pick(POOL.path));
    let url;
    try {
      url = new URL(target.startsWith("/") ? `https://${pick(["shop.example", "shop.example", "evil.example", "[::1]:8080", "SHOP.example:443"])}${target}` : "https://shop.example/").href;
    } catch {
      continue;
    }
    const request = { method: pick(POOL.method), url, headers, ...(next() < 0.3 ? { rawTarget: target } : {}) };
    // Either a proven address that belongs to no crawler, or any address that the client may have chosen.
    const address = next() < 0.5 ? { clientIp: "9.9.9.9" } : { clientIp: pick(POOL.ip), clientIpUnproven: true };
    const platform = { platform: pick(["generic", "node", "hono", "astro", "vercel", "cloudflare"]), ...address };
    const facts = { request, status: pick(POOL.status), contentType: pick(POOL.type), platform };
    try {
      const event = await observer.observe(facts);
      const token = await observer.mintToken(facts);
      if (event) {
        events++;
        if (event.identity?.status === "verified" || event.signature?.outcome === "verified") fail("untrusted request was verified", JSON.stringify(event));
        if (!event.request.path.startsWith("/") || event.request.path.includes("?") || event.request.path.length > 1024) fail("path is not clean", event.request.path);
        if (!HINTS.has(event.hint)) fail("unknown hint", event.hint);
        if (event.net.ip !== undefined && (address.clientIpUnproven || !event.identity?.verifiable)) fail("an unproven address left the process", JSON.stringify(event.net));
        if (/9f86d081884c7d659a2f|\w(?:@|(?<!%20)%(?:25)*40)b\.[a-z]{2}/i.test(event.request.path)) fail("a secret stayed in the path", event.request.path);
        if (sample.length < 2000) sample.push(event);
        if (i % 20 === 0) {
          const again = await observer.observe(facts);
          const strip = (e) => JSON.stringify({ ...e, eventId: 0 });
          if (strip(again) !== strip(event)) fail("the same request gave another event", `${strip(event)}\n${strip(again)}`);
        }
      }
      if (i % 5 === 0) {
        const good = token?.token;
        const t = pick([good, damage(good ?? "wk2.x"), "wk2.", "wk2." + "A".repeat(52), undefined, 5, {}]);
        const body = JSON.stringify({ v: 2, q: pick([0, 1, -1, 1.5, "x"]), n: pick(["abcdefghijkl", "", "x".repeat(99)]), p: pick(POOL.path), y: pick(POOL.value), vis: pick([0, 1000, 5, null]), sd: pick([0, 25, 7]), li: 1, at: pick([0, 1, 99, "x"]), t, r: pick(POOL.value), u: pick(POOL.value), ah: pick(["comet", "__proto__"]) });
        const post = { request: { method: "POST", url: "https://shop.example/_a/e", headers: new Headers({ "sec-fetch-site": "same-origin" }) }, platform };
        const text = next() < 0.8 ? body : damage(body);
        const page = await observer.observePage({ body: text, ...post });
        if (page && page.binding.status === "ok" && !(good && text.includes(good) && new URL(url).host === "shop.example")) fail("a token that is not ours was accepted", JSON.stringify({ page, good }));
        if (page) sample.push(page);
        const elsewhere = await stranger.observePage({ body: text, ...post });
        if (elsewhere?.binding.status === "ok") fail("a token worked with another secret", text);
      }
    } catch (err) {
      fail("threw", `${err?.stack}\n${url}\n${JSON.stringify([...headers])}`);
    }
    if (sample.length >= 2000) {
      try {
        labelEvents(sample);
      } catch (err) {
        fail("labels threw", err?.stack);
      }
      sample = [];
    }
  }
  await new Promise((r) => setTimeout(r, 50));
  if (asked.size === 0) fail("no address list was renewed, so that part was not tested", "");
  for (const [url, times] of asked) if (times > 1) fail("a vendor was asked more than once a day", `${url}: ${times}`);
  return { count, events, failures: [...failures] };
}

/** Long repetitive input is what makes a careless pattern slow. Returns the slowest of about 2,000 shapes. */
async function worstCase() {
  const units = ["1", "9.", "Version/1", "Version/1.1 ", "Chrome/1", "a", "a@", "@", "aA", "a1", ".", "a.", "-", "%40", "%25", "(", "()", " ", ";", ",", "=", '"', "\\", "/", "bot", "bot/", "Mozilla ", "1.", ":A", "?1", ";q=1,", "text/html,", '"@authority" ', "sig=(", "sig=();"];
  const names = ["path", "user-agent", "accept", "referer", "signature-input", "signature-agent", "signature", "sec-ch-ua", "purpose"];
  const observer = createObserver({ siteSecret: SECRET, publicHosts: ["shop.example"], env: "production", sink: { send: async () => {} }, fetchKeyDirectory: async () => new Response("", { status: 500 }) });
  let worst = { ms: 0, shape: "" };
  for (const size of [4000, 15_000]) for (const unit of units) for (const [before, after] of [["", ""], ["a", "@"], ["x", "!"], ["Version/1", " Safari"]]) for (const name of names) {
    const long = before + unit.repeat(Math.ceil(size / unit.length)) + after;
    // Like a browser, or most rules would not even look at a strange User-Agent.
    const headers = new Headers({ "user-agent": "GPTBot/1", accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" });
    if (name.startsWith("signature")) for (const [k, v] of [["signature-agent", '"https://chatgpt.com"'], ["signature-input", 'sig=("@authority");tag="web-bot-auth"'], ["signature", "sig=:AAAA:"]]) headers.set(k, v);
    if (name !== "path") headers.set(name, long);
    const request = { method: "GET", url: name === "path" ? new URL(`https://shop.example/${long}`).href : "https://shop.example/", headers };
    let ms = Infinity;
    for (let i = 0; i < 4; i++) {
      const t = performance.now();
      await observer.observe({ request, status: 200, contentType: "text/html", platform: { platform: "node", clientIp: "9.9.9.9" } });
      ms = Math.min(ms, performance.now() - t);
    }
    if (ms > worst.ms) worst = { ms, shape: `${name}: ${JSON.stringify(unit)} for ${size} characters${after && `, then ${after}`}` };
  }
  return worst;
}

async function speed() {
  const quantile = (list, q) => list.sort((a, b) => a - b)[Math.floor(list.length * q)];
  const ms = (n) => `${n.toFixed(3)} ms`;
  const create = [];
  for (let i = 0; i < 3000; i++) {
    const t = performance.now();
    createObserver({ siteSecret: SECRET, publicHosts: ["shop.example"], sink: { send: async () => {} } });
    create.push(performance.now() - t);
  }
  const observer = createObserver({ siteSecret: SECRET, publicHosts: ["shop.example"], sink: { send: async () => {} } });
  const shapes = [
    { "user-agent": POOL.ua[7], accept: "text/html", "accept-language": "en", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    { "user-agent": POOL.ua[3], accept: "*/*" },
    { "user-agent": "curl/8" },
  ].map((h) => new Headers(h));
  const observe = [];
  for (let i = 0; i < 30_000; i++) {
    const facts = { request: { method: "GET", url: `https://shop.example/p/${i % 500}`, headers: shapes[i % 3] }, status: 200, contentType: "text/html", platform: { platform: "node", clientIp: "66.249.66.1" } };
    const t = performance.now();
    await observer.observe(facts);
    if (i > 2000) observe.push(performance.now() - t);
  }
  const result = { create: quantile(create, 0.5), p50: quantile(observe, 0.5), p99: quantile(observe, 0.99) };
  console.log(`speed: createObserver() p50 ${ms(result.create)}, observe() p50 ${ms(result.p50)}, p99 ${ms(result.p99)}`);
  // A busy machine makes single calls slow, so the limit is judged on the best of three rounds.
  return result.p99 < 0.5 && result.create < 0.05;
}

if (!isMainThread) {
  parentPort.postMessage(await fuzz(workerData));
} else {
  const seed = flag("seed", 1);
  const count = flag("count", 450_000);
  const workers = Math.max(1, Math.min(4, availableParallelism() - 2));
  const start = performance.now();
  const results = await Promise.all(
    Array.from({ length: workers }, (_, i) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { seed: seed * 1000 + i, count: Math.ceil(count / workers) } });
      worker.once("message", resolve).once("error", reject).once("exit", (code) => reject(new Error(`a worker exited with ${code}`)));
    })),
  );
  const total = results.reduce((n, r) => ({ count: n.count + r.count, events: n.events + r.events }), { count: 0, events: 0 });
  const failures = new Map();
  for (const [rule, { count: n, first }] of results.flatMap((r) => r.failures)) {
    const known = failures.get(rule) ?? { n: 0, first };
    known.n += n;
    failures.set(rule, known);
  }
  console.log(`fuzz: ${total.count} requests, ${total.events} events, seed ${seed}, ${Math.round((performance.now() - start) / 1000)} s, ${failures.size === 0 ? "no failure" : "FAILURES"}`);
  for (const [rule, { n, first }] of failures) console.log(`  ✗ ${rule}: ${n} times\n    ${first.replace(/\n/g, "\n    ")}`);
  const worst = await worstCase();
  const linear = worst.ms < 5;
  console.log(`${linear ? "" : "  ✗ too slow, "}slowest long input: ${worst.ms.toFixed(2)} ms (${worst.shape})`);
  let fast = false;
  for (let i = 0; i < 3 && !fast; i++) fast = await speed();
  if (!fast) console.log("  ✗ too slow: the limits are 0.05 ms for createObserver() p50 and 0.5 ms for observe() p99");
  process.exitCode = failures.size > 0 || !linear || !fast ? 1 : 0;
}
