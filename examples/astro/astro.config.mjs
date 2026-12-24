import node from "@astrojs/node";
import { defineConfig } from "astro/config";

// Middleware runs only for pages rendered on demand, not for prerendered ones.
export default defineConfig({ output: "server", adapter: node({ mode: "standalone" }) });
