import express from "express";
import { agentTelemetry } from "@weelkit/agent-telemetry/node";

const app = express();
const telemetry = agentTelemetry();
app.use(telemetry);

app.get("/", (_req, res) => {
  res.send('<!doctype html><title>Shop</title><script defer src="/_a/b.js"></script><h1>Shop</h1>');
});

const server = app.listen(process.env.PORT ?? 3000);

// Without this, a deploy loses the events of the last few seconds.
process.once("SIGTERM", () => server.close(() => telemetry.shutdown().then(() => process.exit(0))));
