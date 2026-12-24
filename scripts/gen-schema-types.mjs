#!/usr/bin/env node
/**
 * Writes `src/schema.ts` from `schema/telemetry-v3.schema.json`. `--check` fails when it is out of date.
 * Supports only the parts of JSON Schema that the file uses, and stops on anything else.
 */
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const schema = JSON.parse(read("../schema/telemetry-v3.schema.json"));

const doc = (s, pad) => (s?.description ? `${pad}/** ${s.description} */\n` : "");
const SCALARS = { string: "string", integer: "number", number: "number", boolean: "boolean", null: "null" };

function type(s, pad) {
  if (s["x-ts"]) return s["x-ts"];
  if (s.$ref) return s.$ref.replace("#/$defs/", "");
  if ("const" in s) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.oneOf) return s.oneOf.map((o) => type(o, pad)).join(" | ");
  if (Array.isArray(s.type)) return s.type.map((t) => SCALARS[t]).join(" | ");
  if (s.type === "array") {
    const item = type(s.items, pad);
    return /[ {]/.test(item) ? `Array<${item}>` : `${item}[]`;
  }
  if (s.type === "object") return body(s, pad);
  if (SCALARS[s.type]) return SCALARS[s.type];
  throw new Error(`unsupported schema: ${JSON.stringify(s)}`);
}

function body(s, pad) {
  const inner = `${pad}  `;
  const required = new Set(s.required ?? []);
  const lines = Object.entries(s.properties).map(
    ([k, v]) => `${doc(v, inner)}${inner}${k}${required.has(k) ? "" : "?"}: ${type(v, inner)};\n`,
  );
  return `{\n${lines.join("")}${pad}}`;
}

const declare = (name, s) =>
  doc(s, "") + (s.type === "object" ? `export interface ${name} ${body(s, "")}\n` : `export type ${name} = ${type(s, "")};\n`);

const out = [
  "// Generated from schema/telemetry-v3.schema.json by `npm run schema`. Do not edit.\n",
  declare(schema.title, schema),
  ...Object.entries(schema.$defs).map(([name, s]) => declare(name, s)),
].join("\n");

const target = new URL("../src/schema.ts", import.meta.url);
if (process.argv.includes("--check")) {
  if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== out) {
    console.error("src/schema.ts is out of date. Run: npm run schema");
    process.exit(1);
  }
} else {
  fs.writeFileSync(target, out);
}
