import { withAgentTelemetry } from "@weelkit/agent-telemetry/cloudflare";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

export default withAgentTelemetry<Env>({
  fetch: (request, env) => env.ASSETS.fetch(request),
});
