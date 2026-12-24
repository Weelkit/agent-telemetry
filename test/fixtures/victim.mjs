// A real server process running the built package. Usage: node victim.mjs <node|express4|express5|hono> [broken-clock]
// Prints one JSON line {port}, then one JSON line per event.
import http from "node:http";
import { agentTelemetry as nodeTelemetry } from "../../dist/adapters/node.js";
import { agentTelemetry as honoTelemetry } from "../../dist/adapters/hono.js";

const [kind, mode] = process.argv.slice(2);
const opts = {
  site: "shop.example",
  maxBatchSize: 1,
  sink: {
    async send(events) {
      for (const e of events) process.stdout.write(`${JSON.stringify(e)}\n`);
    },
  },
  ...(mode === "broken-clock" ? { nowMs: () => { throw new Error("clock is broken"); } } : {}),
};
const page = "<h1>ok</h1>";
const ready = (port) => process.stdout.write(`${JSON.stringify({ port })}\n`);

if (kind === "node") {
  const mw = nodeTelemetry(opts);
  const server = http.createServer((req, res) =>
    mw(req, res, () => {
      res.setHeader("content-type", "text/html");
      res.end(page);
    }),
  );
  server.listen(0, "127.0.0.1", () => ready(server.address().port));
} else if (kind === "express4" || kind === "express5") {
  const { default: express } = await import(kind === "express4" ? "express4" : "express");
  const app = express();
  app.use(nodeTelemetry(opts));
  app.get("/", (_req, res) => res.type("html").send(page));
  const server = app.listen(0, "127.0.0.1", () => ready(server.address().port));
} else if (kind === "hono") {
  const { Hono } = await import("hono");
  const { serve } = await import("@hono/node-server");
  const app = new Hono();
  app.use(honoTelemetry(opts));
  app.get("/", (c) => c.html(page));
  serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => ready(info.port));
}
