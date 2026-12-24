# @weelkit/agent-telemetry

**See which AI agents, crawlers and browsers visit your site, with the evidence for every label.**

- Confirms a genuine GPTBot by OpenAI's published addresses, and other agents by their signature. It calls a bot fake only if the operator says that its list is complete. OpenAI does not say so, so a GPTBot from elsewhere stays `claimed`.
- Names the AI product behind a visit, such as ChatGPT, Gemini, Perplexity or Copilot, when the browser or the link gives it away. The mobile apps of Claude and Gemini do not.
- Reports page views a second after they begin, with a 1.5 KB script that sets no cookies, stores nothing and computes no fingerprint. With a site secret, the requests of one visitor on one day share a pseudonym.
- Says `unknown` when it does not know. Old iPhones, text browsers and assistive technology are not called bots for the headers they lack.
- Runs in your own server or edge function. No dependencies, and the core never needs an account.

## Install

```bash
npm install @weelkit/agent-telemetry
```

```js
// Express, Connect
import { agentTelemetry } from "@weelkit/agent-telemetry/node";
app.use(agentTelemetry());

// Hono on Node, Bun, Deno or Workers
import { agentTelemetry } from "@weelkit/agent-telemetry/hono";
app.use(agentTelemetry());

// Astro: src/middleware.js. If your 404 page is prerendered, also add agentTelemetryRoutes() to `integrations` in astro.config.mjs
import { agentTelemetry } from "@weelkit/agent-telemetry/astro";
export const onRequest = agentTelemetry();

// Cloudflare Workers. With static assets, wrangler.jsonc needs "run_worker_first": ["/*", "!/assets/*"], or the Worker sees no page
import { withAgentTelemetry } from "@weelkit/agent-telemetry/cloudflare";
export default withAgentTelemetry({ fetch: (request, env) => env.ASSETS.fetch(request) });

// Next.js 16: proxy.js. Up to 15: middleware.js, with `export { proxy as middleware }`
export { proxy } from "@weelkit/agent-telemetry/next";
```

Complete apps, also for Fastify: [`examples/`](examples). Then add the script to your pages, which the SDK serves itself. If your site has a base path, put it in front: `/docs/_a/b.js`.

```html
<script defer src="/_a/b.js"></script>
```

Without any settings, events are printed during development. `npx @weelkit/agent-telemetry inspect` shows them live, with a reason for every label. It prints the two variables that connect your app to it.

## Settings for production

- **`WEELKIT_SITE_SECRET`** ties page views to requests. At least 32 bytes: `openssl rand -hex 32`. It stays on your server.
- **`WEELKIT_PUBLIC_HOSTS`**, such as `shop.example,www.shop.example`, are the only hosts that signatures count for.
- **Behind your own proxy**, pass `trustProxy: 1`, the number of proxies you control. Without it, crawlers cannot be checked by address, and page views get weaker labels.
- **Behind a CDN**, the `edge` option takes over its bot findings, once a signature, secret, certificate or private network proves that the request came through it.
- **Before a process ends**, call `await telemetry.shutdown()` on what the adapter returned, so that the last events are sent. `flush()` sends them and goes on. AWS Lambda, Netlify Functions and Cloud Run may stop a process between requests, so await `flush()` in each request there. On Cloud Run, instance-based billing also solves it.
- **Address lists** come with the package. If a visitor names a bot, its address is not on the list and our copy is over a day old, the SDK fetches the operator's public list again in the background, at most once a day per process. `refreshAddressLists: false` turns that off. An old list still confirms genuine bots, but it exposes fake ones for 14 days at most. A log line tells you when a list is too old. `customIpRanges` takes a copy of your own.
- **Check a live site** with `npx @weelkit/agent-telemetry doctor https://shop.example`. It names what is wrong and how to repair it.

## Send events where you like

```js
import { ndjsonSink, otlpSink, webhookSink } from "@weelkit/agent-telemetry";
agentTelemetry({ sink: ndjsonSink() });                                              // one JSON line per event, for any log pipeline
agentTelemetry({ sink: otlpSink({ url: "http://localhost:4318/v1/logs" }) });        // OpenTelemetry
agentTelemetry({ sink: webhookSink({ url: "https://…", secret: "…" }) });            // your backend, signed
```

To use Weelkit, set `WEELKIT_ENDPOINT` and `WEELKIT_INGEST_KEY` instead. A sink is `{ send(events) }`, so your own takes one line. The format is a [JSON Schema](schema/telemetry-v3.schema.json).

## Final labels

An event holds evidence. Whether somebody used the page is known only when its page event arrives. This library puts the two together:

```js
import { createLabeler, createSaver, describeVisitor, labelEvents } from "@weelkit/agent-telemetry/labels";
const labeler = createLabeler();
const save = createSaver((updates) => db.upsert(updates));                     // tries again what could not be saved
await save(labeler.add(events));                                               // as events arrive
setInterval(() => save(labeler.sweep()).catch(console.error), 60_000);
const visitors = labelEvents(allEventsOfADay).map(describeVisitor);            // or all at once, and in words: "Browser with input, from chatgpt"
```

A label is for example `ai_training_crawler`, `ai_user_fetch`, `browser_interactive`, `browser_no_input`, `automation` or `unknown`, with a confidence and its reasons. A visit that began with a link in an AI product also has a `referral`. One labeler has to see all events of a site, and it keeps them in memory: [`examples/receiver`](examples/receiver), a backend in one file, shows how to survive a restart. For other languages, [`label-cases.json`](schema/label-cases.json) lists inputs and expected results.

## Markdown for agents

`negotiateMarkdownResponse(request, renderHtml)` from `@weelkit/agent-telemetry/markdown` answers `Accept: text/markdown` with Markdown, and everybody else with your page.

## What it does not do

- **Block anything, or prove that a visitor is human.** Labels are evidence for you to judge. `browser_interactive` means that the browser reported a click, key press, touch or wheel turn. An agent that drives a real browser does that, too.
- **See whether a page exists, in the Next.js proxy.** It runs before the answer, so `status` is `null` and a missing page looks like any other. Count page events there.
- **See requests that a CDN answers from its cache.** The script still counts those page views, with at most `moderate` confidence. Pages from a browser's own cache are counted apart, as `unbound`, and so is Safari before 16.4, which does not show the script its visit token.
- **Store addresses of ordinary visitors.** An event carries a client address only when it names a bot that can be checked with it. Emails, ids and long tokens are removed from paths. [SECURITY.md](SECURITY.md) lists the formats; add your own with `redactPath`.

## Checked on every change

- Script: 1.5 KB gzipped. Server code: up to 61 KB gzipped, a third of it address lists.
- 85 request shapes that real people send: none is labelled automation. We recorded 15 of them, 34 have a User-Agent from a public list of real devices, and 36 are built from documentation or source code.
- 450,000 malformed or hostile requests: no exception, no false `verified`. One request costs less than 0.5 ms (99th percentile). The security code is broken on purpose in 132 places, and the tests notice each one.

MIT. [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)
