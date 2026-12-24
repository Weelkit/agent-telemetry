#!/usr/bin/env node
/**
 * Fails when the browser script (`dist/beacon.global.js`) is larger than 1,536 bytes gzipped.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../dist");
const beaconPath = path.join(distDir, "beacon.global.js");

const HARD_LIMIT_GZ = 1536;
const raw = fs.readFileSync(beaconPath);
const gz = zlib.gzipSync(raw, { level: 9 });
const br = zlib.brotliCompressSync(raw);

console.log(
  `[size-check] beacon.global.js: ${raw.length} B raw | ${gz.length} B gzip | ${br.length} B brotli (limit: ${HARD_LIMIT_GZ} B gzip)`,
);

if (gz.length > HARD_LIMIT_GZ) {
  console.error(`FAIL: beacon.global.js exceeds ${HARD_LIMIT_GZ} B gzipped (${gz.length} B)`);
  process.exit(1);
}
