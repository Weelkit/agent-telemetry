/**
 * Events as OpenTelemetry log records, over OTLP/HTTP with JSON. Standard attribute names where there are
 * any, and `web_agent.*` / `web_page.*` for the rest. Client addresses are never exported.
 */

import { post, type PostOptions } from "../delivery";
import { warnOnce } from "../detached";
import { SDK_VERSION } from "../version";
import type { TelemetryEvent, TelemetrySink } from "../types";
import { describeEvent } from "./console";

type Value = string | number | boolean | readonly string[] | null | undefined;

const encode = (v: Exclude<Value, null | undefined>): object =>
  typeof v === "string"
    ? { stringValue: v }
    : typeof v === "boolean"
      ? { boolValue: v }
      : typeof v === "number"
        ? Number.isInteger(v)
          ? { intValue: String(v) } // Protobuf's JSON form of a 64-bit integer.
          : { doubleValue: v }
        : { arrayValue: { values: v.map((s) => ({ stringValue: s })) } };

const attributes = (values: Record<string, Value>) =>
  Object.entries(values).flatMap(([key, v]) => (v === undefined || v === null ? [] : [{ key, value: encode(v) }]));

function attributesOf(event: TelemetryEvent): Record<string, Value> {
  const { identity, referral } = event;
  const common = {
    "log.record.uid": event.eventId,
    "server.address": event.site,
    "geo.country.iso_code": event.net.country,
    "web_agent.visitor_key": event.net.visitorKey,
    "web_agent.name": identity?.name,
    "web_agent.operator": identity?.operator,
    "web_agent.class": identity?.class,
    "web_agent.identity.status": identity?.status,
    "web_agent.identity.method": identity?.edgeCheck.method,
    "web_agent.referral.source": referral?.source,
    "web_agent.referral.via": referral?.via,
    "web_agent.referral.paid": referral?.paid,
  };
  if (event.kind === "page") {
    const { page, binding } = event;
    return {
      ...common,
      "url.path": page.path,
      "web_page.instance": page.instance,
      "web_page.seq": page.seq,
      "web_page.nav": page.nav,
      "web_page.visible_ms": page.visibleMs,
      "web_page.scroll_pct": page.scrollPct,
      "web_page.interacted": page.interacted,
      "web_page.embedded": page.embedded,
      "web_page.referrer_origin": page.referrerOrigin,
      "web_page.utm_source": page.utmSource,
      "web_page.ai_browser": page.aiBrowser,
      "web_page.token_status": binding.status,
      "web_page.token_id": binding.tokenId,
      "user_agent.synthetic.type": page.automation ? "bot" : undefined,
    };
  }
  const { request, client, mcp } = event;
  const bot = identity !== null || client.kind === "automated_browser" || client.kind === "http_client";
  return {
    ...common,
    "http.request.method": request.method,
    "http.response.status_code": request.status,
    "url.path": request.path,
    "user_agent.original": client.ua,
    "user_agent.synthetic.type": identity?.class === "monitor" ? "test" : bot ? "bot" : undefined,
    "web_agent.client.kind": client.kind,
    "web_agent.client.evidence": client.evidence,
    "web_agent.surface": request.surface,
    "web_agent.outcome": request.outcome,
    "web_agent.hint": event.hint,
    "web_agent.sample_rate": event.sampleRate,
    "web_page.token_id": event.tokenId,
    "mcp.method.name": mcp?.method,
    "gen_ai.tool.name": mcp?.tool,
  };
}

export interface OtlpSinkOptions extends PostOptions {
  /** Address of the collector's log endpoint, for example `http://localhost:4318/v1/logs`. */
  url: string;
  /** Value of `service.name`. Default "agent-telemetry". */
  serviceName?: string;
}

/** The specification names the answers that may be tried again. A plain 500 is not among them. */
const RETRY = new Set([429, 502, 503, 504]);

export function otlpSink({ serviceName = "agent-telemetry", ...opts }: OtlpSinkOptions): TelemetrySink {
  return {
    async send(events) {
      const logRecords = events.map((event) => ({
        // Nanoseconds do not fit into a number, so the digits are added as text.
        timeUnixNano: `${Date.parse(event.ts)}000000`,
        observedTimeUnixNano: `${Date.now()}000000`,
        severityNumber: 9,
        severityText: "INFO",
        eventName: event.kind === "page" ? "web_page.view" : "web_agent.request",
        body: { stringValue: describeEvent(event) },
        attributes: attributes(attributesOf(event)),
      }));
      // One resource per environment. All events in a batch come from one process, so there is only one.
      const resource = { attributes: attributes({ "service.name": serviceName, "deployment.environment.name": events[0]?.env }) };
      const scope = { name: "@weelkit/agent-telemetry", version: SDK_VERSION };
      const answer = await post(JSON.stringify({ resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords }] }] }), "application/json", opts, (status) => RETRY.has(status));
      const partial = (answer as { partialSuccess?: { rejectedLogRecords?: string | number; errorMessage?: string } } | undefined)?.partialSuccess;
      if (Number(partial?.rejectedLogRecords) > 0) warnOnce("otlp-partial", `The collector refused ${Number(partial!.rejectedLogRecords)} record(s): ${String(partial!.errorMessage ?? "no reason given").replace(/[^\x20-\x7e]/g, " ").slice(0, 200)}`);
    },
  };
}
