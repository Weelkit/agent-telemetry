/**
 * `@weelkit/agent-telemetry`: the parts that work on any runtime. Most sites only need an adapter, such
 * as `@weelkit/agent-telemetry/node`.
 */

export { createObserver, explainRequest, readMcp } from "./observer";
export type { Observer, RequestLike, ResponseFacts } from "./observer";

export { consoleSink, describeEvent } from "./sinks/console";
export { webhookSink, weelkitSink } from "./sinks/http";
export type { WebhookSinkOptions, WeelkitSinkOptions } from "./sinks/http";
export { ndjsonSink } from "./sinks/ndjson";
export type { NdjsonSinkOptions } from "./sinks/ndjson";
export { otlpSink } from "./sinks/otlp";
export type { OtlpSinkOptions } from "./sinks/otlp";
export { DeliveryError } from "./delivery";

export { attestRequest, signEdgeVerdict } from "./edge-trust";
export type { EdgeFacts, EdgeProof, EdgeTrust } from "./edge-trust";
export { cloudflareVerdict, vercelVerdict } from "./edge";

export { checkWebBotAuth } from "./rfc9421";
export type { SignerEntry } from "./registry";
export { detectAiReferral, REGISTRY_VERSION } from "./registry";
export { BEACON_SCRIPT } from "./client/script";
export { SDK_VERSION } from "./version";
export type * from "./types";
