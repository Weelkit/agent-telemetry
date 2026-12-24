// Compiled, never run: the README's snippets against Cloudflare's own types.
import { withAgentTelemetry } from "../../../dist/adapters/cloudflare.js";

interface Env {
  ASSETS: Fetcher;
}
interface Empty {}

export const readme: ExportedHandler<Env> = withAgentTelemetry<Env>({ fetch: (request, env) => env.ASSETS.fetch(request) });
export const empty = withAgentTelemetry<Empty>({ fetch: (request) => new Response(request.url) });

const own = {
  async fetch(request, env, ctx) {
    ctx.waitUntil(Promise.resolve());
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller) {
    controller.noRetry();
  },
} satisfies ExportedHandler<Env>;
export default withAgentTelemetry(own) satisfies ExportedHandler<Env>;
