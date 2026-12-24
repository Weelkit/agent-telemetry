// A server that is stopped while events wait. Usage: node shutdown.mjs <receiver url> <signals|own>
import http from "node:http";
import { agentTelemetry } from "../../dist/adapters/node.js";

const [endpoint, mode] = process.argv.slice(2);
const telemetry = agentTelemetry({ endpoint, ingestKey: "k", env: "production", flushIntervalMs: 60_000, handleSignals: mode === "signals" });
const server = http.createServer((req, res) => telemetry(req, res, () => res.setHeader("content-type", "text/html").end("ok")));
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
if (mode === "own") {
  process.once("SIGTERM", async () => {
    server.close();
    await telemetry.shutdown();
    process.exit(7);
  });
}
