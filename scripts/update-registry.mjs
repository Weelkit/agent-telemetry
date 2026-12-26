#!/usr/bin/env node
/**
 * Refreshes `src/data/ip-snapshot.json` from the address lists the vendors publish.
 *
 *   node scripts/update-registry.mjs                 refresh, refusing suspicious changes
 *   node scripts/update-registry.mjs --check         change nothing
 *   node scripts/update-registry.mjs --allow-shrink  accept a list that lost over 30% of its entries
 *
 * A list that cannot be fetched keeps its old copy AND its old date, so its age stays honest. All others are
 * still written. The exit code is 1 if any list failed. When no list changed, the file stays as it is until its
 * copies are a week old: a newer date alone is worth a release only now and then.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractPrefixes, reviewFeed } from "../src/feeds.ts";

const REFRESH_DATES_AFTER_MS = 7 * 86_400_000;

/** One busy moment at a vendor should not cost its list a day. */
async function load(url, { fetcher, pauseMs }) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetcher(url, { redirect: "manual", headers: { "user-agent": "ip-range-snapshot/1.0" }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status || res.type || "redirect"}`);
      }
      return await res.text();
    } catch (err) {
      if (attempt >= 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, pauseMs * 4 ** attempt));
    }
  }
}

/** Returns the new snapshot, and what to tell the person who runs this. Writes nothing. */
export async function refresh({ registry, previous, allowShrink = false, fetcher = fetch, pauseMs = 1000, now = new Date() }) {
  const documents = new Map();
  const problems = [];
  const report = [];
  let changed = false;
  const entries = await Promise.all(
    Object.entries(registry.feeds).map(async ([id, feed]) => {
      const old = previous.feeds[id];
      try {
        if (!documents.has(feed.url)) documents.set(feed.url, load(feed.url, { fetcher, pauseMs }));
        const { cidrs, exhaustive } = extractPrefixes(await documents.get(feed.url), feed);
        const issues = reviewFeed({ feed, cidrs, exhaustive, oldCidrs: old?.cidrs, allowShrink });
        if (issues.length > 0) throw new Error(issues.join("; "));
        const oldSet = new Set(old?.cidrs ?? []);
        const added = cidrs.filter((c) => !oldSet.has(c)).length;
        const removed = oldSet.size - (cidrs.length - added);
        if (added + removed > 0) changed = true;
        report.push(`ok    ${id}: ${cidrs.length} prefixes (+${added} -${removed})`);
        return [id, { fetchedAt: now.toISOString(), cidrs }];
      } catch (err) {
        problems.push(id);
        report.push(`FAIL  ${id}: ${err instanceof Error ? err.message : err}${old ? ` (keeping the copy from ${old.fetchedAt})` : ""}`);
        return old ? [id, old] : null;
      }
    }),
  );
  const snapshot = { generatedAt: now.toISOString(), feeds: Object.fromEntries(entries.filter(Boolean)) };
  const isDue = !previous.generatedAt || now.getTime() - Date.parse(previous.generatedAt) >= REFRESH_DATES_AFTER_MS;
  return { snapshot, problems, report, worthWriting: changed || (isDue && problems.length < entries.length) };
}

/** One list per line keeps the file small and its history readable. */
function print({ generatedAt, feeds }) {
  const lines = Object.entries(feeds).map(([id, f]) => `    ${JSON.stringify(id)}: ${JSON.stringify(f)}`);
  return `{\n  "generatedAt": ${JSON.stringify(generatedAt)},\n  "feeds": {\n${lines.join(",\n")}\n  }\n}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const snapshotPath = path.join(root, "src/data/ip-snapshot.json");
  const registry = JSON.parse(fs.readFileSync(path.join(root, "src/data/registry.json"), "utf8"));
  const previous = fs.existsSync(snapshotPath) ? JSON.parse(fs.readFileSync(snapshotPath, "utf8")) : { feeds: {} };
  const { snapshot, problems, report, worthWriting } = await refresh({ registry, previous, allowShrink: process.argv.includes("--allow-shrink") });
  for (const line of report) console.log(line);
  const check = process.argv.includes("--check");
  if (!check && worthWriting) fs.writeFileSync(snapshotPath, print(snapshot));
  const total = Object.keys(registry.feeds).length;
  console.log(`${total - problems.length}/${total} lists ${check ? "checked" : worthWriting ? "refreshed" : "are unchanged, nothing written"}`);
  if (problems.length > 0) process.exitCode = 1;
}
