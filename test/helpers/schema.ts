import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

type Json = { [k: string]: unknown };

/** Receivers ignore unknown fields. The SDK must not send any, so here they are errors. */
function closed(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closed);
  if (typeof node !== "object" || node === null) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node as Json)) if (k !== "x-ts") out[k] = closed(v);
  if (out.properties && out.type === "object") out.additionalProperties = false;
  return out;
}

const schema = closed(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../schema/telemetry-v3.schema.json"), "utf8"))) as Json;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(schema, "v3");

/** Reasons why this is not a valid `name`, or an empty list. */
export function problems(value: unknown, name = "TelemetryEvent"): string[] {
  const kind = (value as { kind?: string } | null)?.kind;
  const def = name === "TelemetryEvent" ? (kind === "page" ? "PageEvent" : "RequestEvent") : name;
  const check = ajv.getSchema(def === "Envelope" ? "v3" : `v3#/$defs/${def}`)!;
  return check(JSON.parse(JSON.stringify(value))) ? [] : check.errors!.map((e) => `${e.instancePath} ${e.message} ${JSON.stringify(e.params)}`);
}
