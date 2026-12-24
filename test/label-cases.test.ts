/**
 * What another implementation would do with `schema/label-cases.json`: run each case, forwards and
 * backwards, and compare. `scripts/mutate.mjs` breaks the rules one by one and expects this file to notice.
 */

import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { labelEvents, type LabelerOptions, type LabelUpdate } from "../src/labels";
import type { TelemetryEvent } from "../src/schema";

interface Case {
  name: string;
  options?: Pick<LabelerOptions, "maxPagesPerVisitor">;
  events: TelemetryEvent[];
  expect: object[];
}
const cases = JSON.parse(fs.readFileSync(new URL("../schema/label-cases.json", import.meta.url), "utf8")) as Case[];
const row = (u: LabelUpdate) => JSON.stringify({ kind: u.kind, site: u.event.site, id: u.kind === "page" ? u.event.page.instance : u.id, ...u.label, ...(u.referral ? { referral: u.referral } : {}) });

describe("schema/label-cases.json", () => {
  it.each(cases)("$name", ({ options, events, expect: wanted }) => {
    const rows = wanted.map((w) => JSON.stringify(w)).sort();
    expect(labelEvents(events, options).map(row).sort()).toEqual(rows);
    expect(labelEvents([...events].reverse(), options).map(row).sort()).toEqual(rows);
  });
});
