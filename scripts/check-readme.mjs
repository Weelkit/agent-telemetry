#!/usr/bin/env node
/** Fails when README.md or CHANGELOG.md says something that the build does not bear out. Needs `dist/`. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { reviewCorpus } from "./lib/corpus.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const readme = read("README.md");
const pkg = JSON.parse(read("package.json"));
const problems = [];
const says = (text, why) => readme.includes(text) || problems.push(`README.md should say "${text}" (${why})`);
const kb = (bytes, digits = 0) => (bytes / 1000).toFixed(digits);

const lines = readme.trimEnd().split("\n").length;
if (lines >= 100) problems.push(`README.md has ${lines} lines; the limit is 99`);

// Sizes
const script = kb(gzipSync(read("dist/beacon.global.js"), { level: 9 }).length, 1);
says(`a ${script} KB script`, "measured");
says(`Script: ${script} KB gzipped`, "measured");
if (!read("CHANGELOG.md").includes(`about ${script} KB gzipped`)) problems.push(`CHANGELOG.md should say "about ${script} KB gzipped"`);
const bundle = async (entry, external = []) => {
  const { outputFiles } = await build({ entryPoints: [path.join(root, entry)], bundle: true, minify: true, format: "esm", write: false, platform: "node", external, logLevel: "error" });
  return gzipSync(outputFiles[0].contents, { level: 9 }).length;
};
const sizes = Object.fromEntries(await Promise.all(["node", "hono", "cloudflare", "next", "astro"].map(async (a) => [a, await bundle(`dist/adapters/${a}.js`, ["cloudflare:workers"])])));
const largest = Math.max(...Object.values(sizes));
says(`up to ${Math.ceil(largest / 1000)} KB gzipped`, `measured: ${JSON.stringify(sizes)}`);
const lists = gzipSync(JSON.stringify(JSON.parse(read("src/data/ip-snapshot.json"))), { level: 9 }).length;
const share = lists / largest;
if (/a third of it address lists/.test(readme) && (share < 0.28 || share > 0.42)) problems.push(`the address lists are ${Math.round(share * 100)}% of the server code, not a third`);

// Counts
const people = JSON.parse(read("test/fixtures/corpus/people.json"));
says(`${people.length} request shapes`, "test/fixtures/corpus/people.json");
// Every row has to show where it comes from, and the README may claim no more than that.
const { counts, problems: unproven } = reviewCorpus(people);
says(`We recorded ${counts.captured} of them, ${counts.listed} have a User-Agent from a public list of real devices, and ${counts.constructed} are built`, "provenance in test/fixtures/corpus/people.json");
problems.push(...unproven.map((p) => `test/fixtures/corpus/people.json: ${p}`));
const registry = JSON.parse(read("src/data/registry.json"));
const longest = Math.max(...Object.values(registry.feeds).filter((f) => f.completeness === "stated").map((f) => f.mismatchMaxAgeHours)) / 24;
says(`exposes fake ones for ${longest} days at most`, "mismatchMaxAgeHours in src/data/registry.json");
if (registry.feeds["openai-gptbot"].completeness === "stated") problems.push("README.md says that OpenAI does not call its list complete, but the registry says that it does");
says(`${Number(/flag\("count", ([\d_]+)\)/.exec(read("scripts/redteam.mjs"))[1].replaceAll("_", "")).toLocaleString("en-US")} malformed`, "scripts/redteam.mjs");
const mutations = read("scripts/mutate.mjs").match(/^ {2}\["/gm).length;
says(`in ${mutations} places`, "scripts/mutate.mjs");
if (/No dependencies/.test(readme) && Object.keys(pkg.dependencies ?? {}).length > 0) problems.push("the package has dependencies now");

// Code: every import must exist
for (const [, block] of readme.matchAll(/```js\n([\s\S]*?)```/g)) {
  for (const [, names, from] of block.matchAll(/(?:import|export) \{([^}]+)\} from "([^"]+)"/g)) {
    const entry = pkg.exports[from.replace(pkg.name, ".")]?.import?.default;
    if (!entry) {
      problems.push(`${from} is not an entry of the package`);
      continue;
    }
    const module = await import(path.join(root, entry));
    for (const name of names.split(",").map((n) => n.trim().split(" as ")[0])) if (!(name in module)) problems.push(`${from} does not export ${name}`);
  }
}
for (const file of ["README.md", "CONTRIBUTING.md", "SECURITY.md"]) {
  for (const [, target] of read(file).matchAll(/\]\((?!https?:|#)([^)#]+)/g)) if (!fs.existsSync(path.join(root, target))) problems.push(`${file} links to ${target}, which does not exist`);
}

console.log(`readme: ${lines} lines, script ${script} KB, server code ${Object.entries(sizes).map(([a, n]) => `${a} ${kb(n, 1)}`).join(", ")} KB, address lists ${kb(lists, 1)} KB`);
for (const p of problems) console.error(`  ✗ ${p}`);
process.exitCode = problems.length > 0 ? 1 : 0;
