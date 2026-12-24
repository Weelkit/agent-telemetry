#!/usr/bin/env node
/**
 * Bundles the browser script into `src/client/script.ts`, so that every adapter can serve it without
 * reading a file. `--check` fails when that copy is out of date.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const result = await build({
  entryPoints: [at("../src/client/global.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  write: false,
  legalComments: "none",
});
const script = result.outputFiles[0].text.trim();
const source = `// Generated from beacon.ts by \`npm run build:beacon\`. Do not edit.\n\nexport const BEACON_SCRIPT = ${JSON.stringify(script)};\n`;
const target = at("../src/client/script.ts");

if (process.argv.includes("--check")) {
  if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== source) {
    console.error("src/client/script.ts is out of date. Run: npm run build:beacon");
    process.exit(1);
  }
} else {
  fs.writeFileSync(target, source);
}
