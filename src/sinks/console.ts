import type { TelemetryEvent, TelemetrySink } from "../types";

/** One line per event, for people. */
export function describeEvent(event: TelemetryEvent): string {
  const { identity, referral } = event;
  const who = identity ? ` ${identity.status}:${identity.name}` : "";
  const from = referral ? ` from=${referral.source}` : "";
  if (event.kind === "page") {
    const { page, binding } = event;
    return `page ${page.path} ${page.nav}${who}${from} visible=${page.visibleMs}ms scroll=${page.scrollPct}% interacted=${page.interacted} token=${binding.status}`;
  }
  const { request, client } = event;
  return `${request.method} ${request.path} ${request.status ?? "-"} ${event.hint}${who}${from} [${client.evidence.join(" ")}]`;
}

export function consoleSink(log: (line: string) => void = console.log): TelemetrySink {
  return {
    async send(events) {
      for (const event of events) log(`[agent-telemetry] ${describeEvent(event)}`.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "?")); // One event, one line.
    },
  };
}
