# Changelog

This project follows [Semantic Versioning](https://semver.org). Before 1.0, a minor version may break the API. The event format has its own version, `v`, now 3.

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
