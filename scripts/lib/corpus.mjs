/**
 * What the rows of `test/fixtures/corpus/people.json` may claim about themselves.
 *
 *   captured     recorded by us from the real program, driven by a script
 *   listed       the User-Agent is on a public list of recorded ones, the other headers are built
 *   constructed  built from documentation or source code, never seen on a device
 */
const RULES = {
  captured: { test: (s) => /driven by a script on \d{4}-\d{2}-\d{2}/.test(s), want: "how and on which day it was recorded" },
  listed: { test: (s) => /matomo-org\/device-detector\b.*\bcommit [0-9a-f]{8}\b/.test(s), want: "the public list and its commit" },
  constructed: { test: (s) => /[a-z0-9-]+\.(?:com|org|net|gov)\b|\bMDN\b|\bchromium docs\b|\bcap-[a-z-]+\b|\bcommit [0-9a-f]{8}\b/i.test(s), want: "a document that can be looked up" },
};
const ADMITS_NOTHING_BEHIND_IT = /none opened|from memory|not re-?verified|\(reported\)|\bTODO\b|\bunknown source\b/i;

/** Returns the number of rows of each kind, and what is wrong with their sources. */
export function reviewCorpus(rows) {
  const counts = { captured: 0, listed: 0, constructed: 0 };
  const problems = [];
  const ids = new Set();
  for (const row of rows) {
    const rule = Object.hasOwn(RULES, row.provenance) ? RULES[row.provenance] : undefined;
    const source = [row.source ?? []].flat().join(" | ");
    if (ids.has(row.id)) problems.push(`${row.id}: this id is there twice`);
    ids.add(row.id);
    if (!rule) {
      problems.push(`${row.id}: provenance must be one of ${Object.keys(RULES).join(", ")}`);
      continue;
    }
    counts[row.provenance]++;
    if (!rule.test(source)) problems.push(`${row.id}: a ${row.provenance} row must name ${rule.want}`);
    if (ADMITS_NOTHING_BEHIND_IT.test(`${source} ${row.note ?? ""}`)) problems.push(`${row.id}: "${source}" is not a source`);
  }
  return { counts, problems };
}
