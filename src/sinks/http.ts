import { post, type PostOptions } from "../delivery";
import { warnOnce } from "../detached";
import type { Envelope, IngestResponse, TelemetryEvent, TelemetrySink } from "../types";

export function envelope(events: TelemetryEvent[]): Envelope {
  return { v: 3, sentAt: new Date().toISOString(), events };
}

/** A receiver may accept a batch and still refuse single events. Say so, or nobody would notice. */
export function reportRejected(answer: unknown): void {
  const rejected = (answer as Partial<IngestResponse> | undefined)?.rejected;
  if (!Array.isArray(rejected) || rejected.length === 0) return;
  const code = String(rejected[0]?.code ?? "unknown").replace(/[^\w.-]/g, "").slice(0, 60);
  warnOnce(`rejected:${code}`, `The receiver refused ${rejected.length} event(s) in one batch. First reason: ${code}`);
}

export interface WebhookSinkOptions extends PostOptions {
  /**
   * Signs each delivery: `x-telemetry-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
   */
  secret?: string;
}

/** POSTs `{ v: 3, sentAt, events }` as JSON to any URL. */
export function webhookSink(opts: WebhookSinkOptions): TelemetrySink {
  return {
    async send(events) {
      const body = JSON.stringify(envelope(events));
      const headers = { ...opts.headers };
      if (opts.secret) {
        const t = Math.floor(Date.now() / 1000);
        const utf8 = new TextEncoder();
        const key = await crypto.subtle.importKey("raw", utf8.encode(opts.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(`${t}.${body}`)));
        headers["x-telemetry-signature"] = `t=${t},v1=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      }
      reportRejected(await post(body, "application/json", { ...opts, headers }));
    },
  };
}

export interface WeelkitSinkOptions extends Omit<PostOptions, "url" | "headers"> {
  /** Ingest URL shown in your Weelkit dashboard. */
  endpoint: string;
  ingestKey: string;
}

export function weelkitSink({ endpoint, ingestKey, ...rest }: WeelkitSinkOptions): TelemetrySink {
  return webhookSink({ ...rest, url: endpoint, headers: { "x-weelkit-ingest-key": ingestKey, "x-weelkit-schema": "v3" } });
}
