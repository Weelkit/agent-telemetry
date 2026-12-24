# Contributing

```bash
npm ci
npm test                  # builds, then runs everything
npm run test:runtimes     # installs the package into real Express, Hono, Workers, Next.js and Astro apps
```

Node 22.18 or later, because scripts load TypeScript directly. Chrome is used if it is installed; `npx playwright-core install firefox webkit` adds the other two engines.

## Rules for changes

1. **Never label a person as automation.** A missing or odd header is not evidence. If a real browser, an old phone, a screen reader's browser or a privacy proxy can send it, the answer is `unknown`. Add the header set to `test/fixtures/corpus/people.json`, and say honestly where it is from: `captured`, `listed` or `constructed`, see `scripts/lib/corpus.mjs`.
2. **Telemetry never breaks the site.** Nothing may throw into the application, delay its response, or run unhandled in the background. Use `runDetached`.
3. **A header proves nothing** until the platform behind it is proven. See `src/platform.ts` and `src/edge-trust.ts`.
4. **Every fix comes with a test** that fails without it.
5. No runtime dependencies. The browser script stays under 1,536 bytes gzipped.

## Adding or changing a bot

Edit `src/data/registry.json`. Each entry needs `source`: a page of the operator, or its source code, that names the bot. The first pattern that fits wins, so `TelegramBot (like TwitterBot)` has to come before Twitterbot. Then add what the page says to `test/fixtures/vendor-facts.json`. The tests compare the two, so copy it from the page and not from the registry.

- Call a bot `ai_training_crawler` only if its operator says that it collects training data.
- Write `"completeness": "stated"` only if the operator says that the list is complete, and `partial` otherwise. An address that is missing from a complete list counts as impersonation. `evidenceUrl` names the page that says so.
- `npm run registry:update` fetches the address lists. If one vendor does not answer, or its list shrinks sharply, that list keeps its old copy and date, and the others are updated.

## Changing the event format

`schema/telemetry-v3.schema.json` is the source. `npm run schema` generates the types. Once 0.1.0 is out, only add optional fields within version 3. `schema/label-cases.json` is written by `test/labels.test.ts` and shows other implementations what the final labels must be.
