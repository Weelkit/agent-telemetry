#!/usr/bin/env node
/**
 * Installs the packed package into each example, as a user would, starts it in its real runtime, and
 * checks what arrives at a local endpoint.
 *
 *   node scripts/live-runtimes.mjs                       every target whose runtime is installed
 *   node scripts/live-runtimes.mjs next16 workers        only these
 *   node scripts/live-runtimes.mjs --dir <folder>        keep installs there and use them again
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const args = process.argv.slice(2);
const dirAt = args.indexOf("--dir");
const keep = dirAt >= 0 ? path.resolve(args.splice(dirAt, 2)[1]) : undefined;
const work = keep ?? fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-live-"));
fs.mkdirSync(work, { recursive: true });

const has = (command) => {
  try {
    execFileSync(command, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const FORBIDDEN_ASTRO = { "src/pages/forbidden.astro": '---\nAstro.response.status = 403;\nAstro.response.headers.set("x-own", "kept");\n---\n<h1>Forbidden</h1>\n' };
const bin = (name) => path.join("node_modules", ".bin", name);
const astroNode = { from: "astro", build: [bin("astro"), "build"], start: () => [process.execPath, "dist/server/entry.mjs"], extra: FORBIDDEN_ASTRO, forbidden: "/forbidden" };
// Several run at once, and two that start together would take the same port for the debugger.
const OWN_INSPECTOR = ["--inspector-port", "0"];
// `--ignore-lock` keeps the server in the foreground.
const astroWorker = { from: "astro-cloudflare", build: [bin("astro"), "build"], start: (port) => [bin("astro"), "preview", "--ignore-lock", "--port", port, "--host", "127.0.0.1"], extra: FORBIDDEN_ASTRO, forbidden: "/forbidden", vars: true };
const next = { from: "nextjs", build: [bin("next"), "build"], start: (port) => [bin("next"), "start", "-p", port, "-H", "127.0.0.1"], next: true };

// With such a page, Astro answers every address it does not know by itself, and never asks the middleware.
const STATIC_404 = (adapter, options = "") => ({
  ...FORBIDDEN_ASTRO,
  "src/pages/404.astro": "---\nexport const prerender = true;\n---\n<h1>Not found</h1>\n",
  "astro.config.mjs": `import adapter from "@astrojs/${adapter}";
import { defineConfig } from "astro/config";
import { agentTelemetryRoutes } from "@weelkit/agent-telemetry/astro";
export default defineConfig({ output: "server", adapter: adapter(${options}), integrations: [agentTelemetryRoutes()] });
`,
});
const CLASS_WORKER = `import { WorkerEntrypoint } from "cloudflare:workers";
import { withAgentTelemetry } from "@weelkit/agent-telemetry/cloudflare";

class Shop extends WorkerEntrypoint<{ ASSETS: { fetch(request: Request): Promise<Response> } }> {
  #name = "Shop";
  fetch(request: Request) {
    return this.env.ASSETS.fetch(request);
  }
  async scheduled() {
    console.log("cron ran for " + this.#name);
  }
}
export default withAgentTelemetry(Shop);
`;
const NEXT_BASE = {
  "next.config.mjs": 'export default { basePath: "/docs", trailingSlash: true };\n',
  "app/layout.jsx": 'export default function Layout({ children }) {\n  return <html lang="en"><head><script defer src="/docs/_a/b.js" /></head><body>{children}</body></html>;\n}\n',
};

/** For older versions, `deps` replaces versions of the example and `move` renames and edits a file. */
const TARGETS = {
  express5: { from: "express", start: () => [process.execPath, "server.js"] },
  express4: { from: "express", deps: { express: "^4.22.3" }, start: () => [process.execPath, "server.js"] },
  fastify: { from: "fastify", jsonErrors: true, start: () => [process.execPath, "server.js"] },
  hono: { from: "hono", start: () => [process.execPath, "server.js"] },
  "hono-bun": { from: "hono", needs: "bun", start: () => ["bun", "app.js"] },
  "hono-deno": { from: "hono", needs: "deno", start: (port) => ["deno", "serve", "-A", "--port", port, "--host", "127.0.0.1", "app.js"] },
  workers: { from: "workers", start: (port) => [bin("wrangler"), "dev", "--port", port, "--ip", "127.0.0.1", ...OWN_INSPECTOR], vars: true },
  "workers-class": { from: "workers", start: (port) => [bin("wrangler"), "dev", "--test-scheduled", "--port", port, "--ip", "127.0.0.1", ...OWN_INSPECTOR], vars: true, extra: { "src/index.ts": CLASS_WORKER }, cron: true },
  next16: next,
  "next16-base-path": { ...next, base: "/docs", extra: NEXT_BASE },
  next15: { ...next, deps: { next: "15.5.31" }, move: ["proxy.js", "middleware.js", (s) => s.replace("{ proxy }", "{ middleware }")] },
  astro7: astroNode,
  "astro7-static-404": { ...astroNode, extra: STATIC_404("node", '{ mode: "standalone" }'), static404: true },
  astro6: { ...astroNode, deps: { astro: "^6.4.8", "@astrojs/node": "^10.0.0" } },
  astro5: { ...astroNode, refusesText: true, deps: { astro: "^5.0.0", "@astrojs/node": "^9.0.0" } },
  "astro5-static-404": { ...astroNode, refusesText: true, extra: STATIC_404("node", '{ mode: "standalone" }'), static404: true, deps: { astro: "^5.0.0", "@astrojs/node": "^9.0.0" } },
  "astro7-cloudflare": astroWorker,
  "astro7-cloudflare-static-404": { ...astroWorker, extra: STATIC_404("cloudflare"), static404: true },
  "astro6-cloudflare": {
    ...astroWorker,
    deps: { astro: "^6.4.8", "@astrojs/cloudflare": "^13.0.0", wrangler: "^4.177.0" },
    // This version still reads Wrangler's own configuration.
    move: ["cloudflare.config.ts", "wrangler.jsonc", () => '{ "name": "shop", "compatibility_date": "2026-12-01" }'],
    start: (port) => [bin("wrangler"), "dev", "--config", "dist/server/wrangler.json", "--port", port, "--ip", "127.0.0.1", ...OWN_INSPECTOR],
  },
};

const run = (cwd, [command, ...rest], env = {}) =>
  new Promise((resolve, reject) => {
    execFile(command, rest, { cwd, env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 1e8 }, (err, out, stderr) => (err ? reject(new Error(`${command} ${rest.join(" ")}\n${out.slice(-3000)}\n${stderr.slice(-3000)}`)) : resolve(out + stderr)));
  });
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(String(port)));
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Sends exactly these headers. */
const ask = (port, target, headers = {}, method = "GET", body) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target, headers: { host: `127.0.0.1:${port}`, ...headers }, timeout: 20_000 }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject).on("timeout", () => req.destroy(new Error("timeout"))).end(body);
  });

/** The same, and follows a redirect to the address with a slash at the end, as browsers do. */
const askThrough = async (port, target, ...rest) => {
  const first = await ask(port, target, ...rest);
  return first.status === 308 && first.headers.location ? ask(port, new URL(first.headers.location, "http://x").pathname, ...rest) : first;
};

const beacon = fs.readFileSync(path.join(root, "dist/beacon.global.js"));
const SECRET = "live-runtimes-secret-0123456789abcdef";
const CHROME = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.9", "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)";
const OPENAI_ADDRESS = JSON.parse(fs.readFileSync(path.join(root, "src/data/ip-snapshot.json"), "utf8")).feeds["openai-gptbot"].cidrs[0].split("/")[0];

async function install(name, target, tarball) {
  const dir = path.join(work, name);
  const example = path.join(root, "examples", target.from);
  fs.mkdirSync(dir, { recursive: true });
  // Sources are copied every time; node_modules may stay.
  for (const entry of fs.readdirSync(dir)) if (entry !== "node_modules" && entry !== "package-lock.json") fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  fs.cpSync(example, dir, { recursive: true, filter: (p) => !/node_modules|\.wrangler|[/\\]dist$/.test(path.relative(example, p)) });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  Object.assign(manifest.dependencies, target.deps, { [pkg.name]: `file:${tarball}` });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2));
  for (const [file, text] of Object.entries(target.extra ?? {})) fs.writeFileSync(path.join(dir, file), text);
  if (target.move) {
    const [from, to, edit] = target.move;
    fs.writeFileSync(path.join(dir, to), edit(fs.readFileSync(path.join(dir, from), "utf8")));
    fs.rmSync(path.join(dir, from));
  }
  fs.rmSync(path.join(dir, "node_modules", pkg.name), { recursive: true, force: true });
  await run(dir, ["npm", "install", "--no-audit", "--no-fund", "--no-package-lock", "--prefer-offline", "--loglevel=error"]);
  return dir;
}

async function check(name, target, tarball) {
  const results = [];
  const test = (what, ok, detail) => results.push({ what, ok: Boolean(ok), ...(ok ? {} : { detail }) });
  const dir = await install(name, target, tarball);

  const events = [];
  const ingest = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      events.push(...JSON.parse(body).events);
      res.end("{}");
    });
  });
  await new Promise((r) => ingest.listen(0, "127.0.0.1", r));
  ingest.unref(); // A failed build must not keep this process alive.
  const port = await freePort();
  const settings = { WEELKIT_SITE_SECRET: SECRET, WEELKIT_ENDPOINT: `http://127.0.0.1:${ingest.address().port}/`, WEELKIT_INGEST_KEY: "k", WEELKIT_PUBLIC_HOSTS: `http://127.0.0.1:${port}`, WEELKIT_ENV: "production" };
  const env = { PORT: port, HOST: "127.0.0.1", CI: "1", NEXT_TELEMETRY_DISABLED: "1", ASTRO_TELEMETRY_DISABLED: "1", WRANGLER_SEND_METRICS: "false", ...(target.vars ? {} : settings) };
  const vars = Object.entries(settings).map(([k, v]) => `${k}="${v}"`).join("\n");
  if (target.vars) fs.writeFileSync(path.join(dir, ".dev.vars"), vars);
  const buildLog = target.build ? await run(dir, target.build, env) : "";
  if (target.build) test("builds without a warning about the package", !/(?:agent-telemetry[^\n]*(?:warn|not supported)|Edge Runtime|Dynamic Code Evaluation)/i.test(buildLog), buildLog.slice(-1500));
  if (target.vars && fs.existsSync(path.join(dir, "dist/server"))) fs.writeFileSync(path.join(dir, "dist/server/.dev.vars"), vars);

  const [command, ...rest] = target.start(port);
  const child = spawn(command, rest, { cwd: dir, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  let exited = false;
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  child.on("exit", () => (exited = true));
  const until = async (find, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
      const found = events.find(find);
      if (found) return found;
    }
    return undefined;
  };
  try {
    for (const end = Date.now() + 60_000; ; await sleep(200)) {
      if (exited || Date.now() > end) throw new Error(`did not start:\n${log.slice(-3000)}`);
      if (await ask(port, "/starting", { "user-agent": "curl/8" }).then(() => true, () => false)) break;
    }

    // Everything is sent first and looked up afterwards, because events arrive in batches of up to 5 seconds.
    const { base = "" } = target;
    const home = base || "/"; // As events write it.
    const page = await ask(port, `${base}/?utm_source=x`, CHROME);
    const token = /wk;desc="?(wk2\.[\w-]+)/.exec([page.headers["server-timing"]].flat().join())?.[1];
    const zipped = await ask(port, `${base}/`, { ...CHROME, "accept-encoding": "gzip" });
    const script = await askThrough(port, `${base}/_a/b.js`);
    const own = { ...CHROME, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" };
    const snapshot = (instance) => JSON.stringify({ v: 2, q: 0, n: instance, p: `${base}/`, y: "navigate", vis: 1000, sd: 25, li: 1, at: 0, t: token });
    const post = (headers, instance) => askThrough(port, `${base}/_a/e`, { ...own, ...headers }, "POST", snapshot(instance));
    const text = await post({ "content-type": "text/plain;charset=UTF-8" }, "instancetext");
    const json = await post({ "content-type": "application/json" }, "instancejson");
    const foreign = await post({ "content-type": "text/plain", origin: "https://evil.example", "sec-fetch-site": "cross-site" }, "instanceevil");
    await ask(port, `${base}/`, { "user-agent": GPTBOT, accept: "*/*", "x-forwarded-for": OPENAI_ADDRESS, "x-real-ip": OPENAI_ADDRESS, "x-vercel-forwarded-for": OPENAI_ADDRESS, "true-client-ip": OPENAI_ADDRESS, "x-vercel-verified-bot": "true", "x-vercel-bot-name": "gptbot", "cf-verified-bot": "true" });
    const now = Math.floor(Date.now() / 1000);
    await ask(port, `${base}/`, { ...CHROME, "signature-agent": '"https://chatgpt.com"', "signature-input": `sig1=("@authority" "@status" "signature-agent");created=${now};expires=${now + 60};keyid="x";tag="web-bot-auth"`, signature: "sig1=:AAAA:" });
    const forbidden = target.forbidden ? await ask(port, target.forbidden, CHROME) : undefined;
    const missing = await askThrough(port, `${base}/not-there`, CHROME);
    if (target.cron) await ask(port, "/__scheduled?cron=*");
    const after = await askThrough(port, target.static404 ? "/" : `${base}/last`, { ...CHROME, "user-agent": GPTBOT });
    await until((e) => (target.static404 ? e.page?.instance === "instancejson" : e.request?.path === `${base}/last`), 12_000);
    await sleep(300);

    const find = (what) => events.find(what);
    // Under load, events of quick requests arrive in any order, so the visit is the one with the page's own token.
    const bound = find((e) => e.page?.instance === "instancejson")?.binding.tokenId;
    const visit = find((e) => e.kind === "request" && e.tokenId === bound && e.request.path === home && e.client.kind === "browser");
    test("the page arrives whole, with a visit token", page.status === 200 && page.body.includes("Shop") && token, { status: page.status, headers: page.headers });
    test("its event says page, status and no address", visit && visit.request.status === (target.next ? null : 200) && visit.request.outcome === "page" && !visit.net.ip, visit);
    test("production, with the site's own name", visit?.env === "production" && visit?.site === `127.0.0.1:${port}`, visit);
    const plain = zipped.headers["content-encoding"] === "gzip" ? gunzipSync(zipped.body).toString() : zipped.body.toString();
    test("a compressed page stays readable", plain.includes("Shop"), zipped.headers);
    test("the browser script is served", script.status === 200 && /javascript/.test(script.headers["content-type"]) && script.body.equals(beacon), { status: script.status, headers: script.headers });
    for (const [type, answer, instance] of [["text", text, "instancetext"], ["JSON", json, "instancejson"]]) {
      const view = find((e) => e.page?.instance === instance);
      // Astro 5 takes a text post for a form and refuses it before our middleware runs. Our script sends JSON.
      if (type === "text" && target.refusesText) {
        test("a page event sent as text is refused by the framework", answer.status === 403 && !view, { status: answer.status, view });
        continue;
      }
      test(`a page event sent as ${type} is bound to its visit`, answer.status === 204 && view?.binding.status === "ok" && visit && view.binding.tokenId === visit.tokenId && view.binding.sameClient !== false, { status: answer.status, view, tokens: events.filter((e) => e.kind === "request").map((e) => [e.request.path, e.tokenId]) });
    }
    test("a page event from another site is not recorded", foreign.status < 500 && !find((e) => e.page?.instance === "instanceevil"), foreign.status);
    const bot = find((e) => e.identity?.name === "GPTBot");
    test("forged platform headers prove nothing", bot && events.every((e) => e.identity?.status !== "verified"), bot);
    const crafted = find((e) => e.signature);
    test("a crafted signature is recorded and harms nothing", crafted && crafted.signature.outcome !== "verified" && after.status < 500, crafted);
    const seen = find((e) => e.request?.path === `${base}/not-there`);
    // Fastify answers with JSON, and JSON is recorded only with `trackApi`.
    test("a missing page stays a 404", missing.status === 404 && (target.jsonErrors || target.static404 ? !seen : target.next ? seen?.request.status === null : seen?.request.outcome === "error"), { status: missing.status, seen });
    if (forbidden) test("a 403 keeps its body and headers", forbidden.status === 403 && forbidden.body.includes("Forbidden") && forbidden.headers["x-own"] === "kept", { status: forbidden.status, headers: forbidden.headers });
    if (target.cron) test("a cron job of a class runs, with its private fields", /cron ran for Shop/.test(log), log.slice(-1500));
    test("the process is alive and complained about nothing", !exited && !/internal error|unhandled|TypeError|ReferenceError/i.test(log), log.slice(-2000));
  } finally {
    try {
      process.kill(-child.pid, "SIGTERM");
      for (let i = 0; i < 40 && !exited; i++) await sleep(50);
      if (!exited) process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    ingest.close();
  }
  return results;
}

const wanted = args.length > 0 ? args : Object.keys(TARGETS);
for (const name of wanted) if (!TARGETS[name]) throw new Error(`Unknown target ${name}. Known: ${Object.keys(TARGETS).join(", ")}`);
const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], { cwd: root, encoding: "utf8" }));
// A new name each time, because npm keeps tarballs by path.
const tarball = path.join(work, `package-${Date.now()}.tgz`);
fs.renameSync(path.join(work, filename), tarball);

let failed = 0;
const queue = [...wanted];
await Promise.all(
  Array.from({ length: Math.min(3, Math.max(1, os.cpus().length >> 1)) }, async () => {
    for (let name; (name = queue.shift()); ) {
      const target = TARGETS[name];
      if (target.needs && !has(target.needs)) {
        console.log(`-     ${name}: ${target.needs} is not installed`);
        continue;
      }
      const start = Date.now();
      let results;
      try {
        results = await check(name, target, tarball);
      } catch (err) {
        results = [{ what: "runs", ok: false, detail: err.message }];
      }
      const bad = results.filter((r) => !r.ok);
      failed += bad.length;
      console.log(`${bad.length === 0 ? "ok   " : "FAIL "} ${name}: ${results.length - bad.length} of ${results.length} checks, ${Math.round((Date.now() - start) / 1000)} s`);
      for (const { what, detail } of bad) console.log(`        ✗ ${what}\n${String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 1500).replace(/^/gm, "          ")}`);
    }
  }),
);
fs.rmSync(tarball);
if (!keep) fs.rmSync(work, { recursive: true, force: true });
process.exitCode = failed > 0 ? 1 : 0;
