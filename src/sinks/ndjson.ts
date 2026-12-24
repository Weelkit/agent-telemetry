import type { TelemetryEvent, TelemetrySink } from "../types";

/** A copy without the client address, which is only meant for a check in memory and never for storage. */
export function withoutAddress(event: TelemetryEvent): TelemetryEvent {
  if (event.net.ip === undefined) return event;
  const { ip: _, ...net } = event.net;
  return { ...event, net } as TelemetryEvent;
}

export interface NdjsonSinkOptions {
  /** Receives one or more complete lines. Default: the console, one call per line. */
  write?: (lines: string) => unknown;
}

/**
 * One JSON object per line, which every log pipeline can read. Client addresses are left out.
 *
 * ```ts
 * ndjsonSink()                                                        // standard output, or Workers Logs
 * ndjsonSink({ write: (lines) => appendFile("events.ndjson", lines) }) // a file, with node:fs/promises
 * ```
 */
export function ndjsonSink({ write }: NdjsonSinkOptions = {}): TelemetrySink {
  return {
    async send(events) {
      const lines = events.map((e) => JSON.stringify(withoutAddress(e)));
      if (write) await write(`${lines.join("\n")}\n`);
      else for (const line of lines) console.log(line);
    },
  };
}
