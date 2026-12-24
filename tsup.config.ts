import fs from "node:fs";
import { defineConfig } from "tsup";
import { BEACON_SCRIPT } from "./src/client/script";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      labels: "src/labels.ts",
      markdown: "src/markdown.ts",
      cli: "src/cli/index.ts",
      "adapters/cloudflare": "src/adapters/cloudflare.ts",
      "adapters/next": "src/adapters/next.ts",
      "adapters/astro": "src/adapters/astro.ts",
      "adapters/hono": "src/adapters/hono.ts",
      "adapters/node": "src/adapters/node.ts",
      "client/beacon": "src/client/beacon.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: false,
    clean: true,
    treeshake: true,
    target: "es2022",
    splitting: true,
    onSuccess: async () => fs.writeFileSync("dist/beacon.global.js", BEACON_SCRIPT),
  },
]);
