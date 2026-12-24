import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/helpers/offline.ts"],
    testTimeout: 30_000, // Several start servers or browsers, and a busy computer takes its time.
    hookTimeout: 30_000,
  },
});
