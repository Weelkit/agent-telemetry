# Changelog

This project follows [Semantic Versioning](https://semver.org). Before 1.0, a minor version may break the API. The event format has its own version, `v`, now 3.

## 0.2.0

**Who is there, and from where**

- Page events and labels have a `referral`: the AI product whose link was opened, from the referrer, the vendor's own marker (Google's AI answers in the UK, advertisements in ChatGPT with `paid: true`) or `utm_source`. It works for cached pages and static sites, too. A page of the site itself, a reload, a program and a tagged link found elsewhere give none.
- `describeVisitor()` in `/labels` says in one line who a label is about.
- Page events have an `identity` when their own sender names itself, signs or was recognised by the platform. So a crawler that runs a cached page is named and is not a browser visit.
- The browser script reports after one second on screen and at the first input, not only when the page is left. A receiver has to keep the newest snapshot of each `page.instance`, as before.

**Fewer wrong answers**

- A signature is `invalid` only if a current key says so or its form is wrong. A key that ran out in our copy is fetched again first, and a signature of another scheme is ignored.
- New signers: Exa, Parallel, You.com and Jina Reader. New bots and corrected classes in the registry. `Claude-User` is `ai_user_fetch` also when Claude Code sends it, and Bytespider is a search crawler.
- Address lists are renewed in the background when an address is missing from a copy that is over a day old. `refreshAddressLists: false` turns that off.
- More HTTP libraries are recognised, and programs that ask for Markdown first. A mail address in a User-Agent is no bot.
- A bot that a platform has verified has the name from the registry, for example `Googlebot` and not `googlebot`.
- `llms.txt` in any folder and other text files are resources. Next.js: addresses that only scanners ask for are `probe`.

**Setup**

- One warning in production without `WEELKIT_SITE_SECRET`.
- On AWS Lambda, Netlify Functions and Cloud Run each event is sent at once, and a warning explains when to call `flush()`.

The event format stays at version 3. New optional fields: `referral` and `identity` on page events, and `referral.paid`.

## 0.1.0

First public release.

- **Adapters** for Node's servers (Express, Fastify, Connect), Hono, Cloudflare Workers, Next.js and Astro.
- **Identity** of AI agents and crawlers from Web Bot Auth signatures (RFC 9421, bound to your `publicHosts`), the operators' address lists, and proven platform verdicts. `verified`, `claimed` and `mismatch` are kept apart. `mismatch` needs a list that its operator calls complete, and a fresh copy of it.
- **Client kind** from headers, with the evidence for it. Whatever is not certain is `unknown`.
- **Browser script** of about 1.5 KB gzipped that reports page views, time on screen, scroll depth and whether anybody used the page. Encrypted visit tokens tie them to the request, without cookies. It works below a base path, in single-page apps, with service workers, and in browsers without the Navigation API.
- **Final labels** without an account: `@weelkit/agent-telemetry/labels`. They do not depend on the order in which events arrive.
- **Sinks**: NDJSON, OpenTelemetry logs, signed webhooks, console, Weelkit. Retries, back-pressure and delivery on shutdown.
- **Markdown for agents**: `@weelkit/agent-telemetry/markdown`.
- **Command line**: `inspect`, `doctor`, `explain`.
- **Behind a CDN**: signed verdicts, shared secret, pinned certificate or private network as proof.

Needs Node 22 or later, or Bun, Deno or Workers. For the types, set `moduleResolution` to `bundler`, `node16` or `nodenext`. The browser script needs optional chaining: Safari 13.1 (iOS 13.4), Chrome 80 or Firefox 74. Visits from older browsers have no page events.
