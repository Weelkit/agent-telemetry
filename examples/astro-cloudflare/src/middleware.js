import { env } from "cloudflare:workers";
import { agentTelemetry } from "@weelkit/agent-telemetry/astro";

// Astro 5 finds the settings by itself. Since version 6 they have to be passed.
export const onRequest = agentTelemetry({ env });
