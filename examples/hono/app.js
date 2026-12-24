import { Hono } from "hono";
import { agentTelemetry } from "@weelkit/agent-telemetry/hono";

const app = new Hono();
app.use(agentTelemetry());

app.get("/", (c) => c.html('<!doctype html><title>Shop</title><script defer src="/_a/b.js"></script><h1>Shop</h1>'));

// Bun, Deno and Workers start this by themselves. For Node, see server.js.
export default app;
