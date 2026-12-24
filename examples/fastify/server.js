import Fastify from "fastify";
import { agentTelemetry } from "@weelkit/agent-telemetry/node";

const app = Fastify();
const telemetry = agentTelemetry();
app.addHook("onRequest", (request, reply, done) => telemetry(request.raw, reply.raw, done));
app.addHook("onClose", () => telemetry.shutdown());

app.get("/", (_request, reply) => {
  reply.type("text/html").send('<!doctype html><title>Shop</title><script defer src="/_a/b.js"></script><h1>Shop</h1>');
});

await app.listen({ port: Number(process.env.PORT ?? 3000) });
