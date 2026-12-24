/** The package as somebody else installs it. Uses `dist/`. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const tsc = path.join(root, "node_modules/typescript/bin/tsc");
const run = (cmd: string, args: string[], cwd = root) => {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: "pipe" });
  } catch (err) {
    const { stdout, stderr } = err as { stdout: string; stderr: string };
    return `FAILED\n${stdout}\n${stderr}`;
  }
};
let dir: string;
let packed: string[];
const entries = Object.keys(pkg.exports).filter((e) => typeof pkg.exports[e] === "object");

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-pkg-"));
  const target = path.join(dir, "node_modules", pkg.name);
  fs.mkdirSync(target, { recursive: true });
  const [tarball] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir])) as [{ filename: string; files: Array<{ path: string }> }];
  packed = tarball.files.map((f) => f.path);
  run("tar", ["-xzf", path.join(dir, tarball.filename), "-C", target, "--strip-components=1"]);
  fs.mkdirSync(path.join(dir, "node_modules/@types"), { recursive: true });
  for (const dep of ["@types/node", "undici-types"]) fs.symlinkSync(path.join(root, "node_modules", dep), path.join(dir, "node_modules", dep));
}, 60_000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("the packed package", () => {
  it("contains what it needs and nothing else", () => {
    // Named one by one, so that a new file in the folder is not published by accident.
    const expected = /^(?:package\.json|README\.md|LICENSE|CHANGELOG\.md|schema\/[\w.-]+\.json|dist\/[\w./-]+\.(?:c?js|d\.c?ts))$/;
    expect(packed.filter((f) => !expected.test(f) || f.includes(".test."))).toEqual([]);
    for (const f of ["README.md", "LICENSE", "CHANGELOG.md", "schema/telemetry-v3.schema.json", "dist/beacon.global.js", "dist/cli.js", "schema/label-cases.json"]) expect(packed).toContain(f);
    expect(pkg.dependencies ?? {}).toEqual({});
  });

  it("every entry point loads with import and with require", () => {
    const names = entries.map((e) => pkg.name + e.slice(1));
    fs.writeFileSync(path.join(dir, "a.mjs"), names.map((n) => `if (!Object.keys(await import(${JSON.stringify(n)})).length) throw new Error(${JSON.stringify(n)});`).join("\n"));
    fs.writeFileSync(path.join(dir, "b.cjs"), names.map((n) => `if (!Object.keys(require(${JSON.stringify(n)})).length) throw new Error(${JSON.stringify(n)});`).join("\n"));
    expect(run(process.execPath, ["a.mjs"], dir)).toBe("");
    expect(run(process.execPath, ["b.cjs"], dir)).toBe("");
  });

  it("has correct types for ES modules, CommonJS and bundlers", () => {
    const code = entries.map((e, i) => `import * as m${i} from ${JSON.stringify(pkg.name + e.slice(1))};\nexport const k${i}: object = m${i};`).join("\n") +
      `\nimport { createObserver, type RequestEvent } from ${JSON.stringify(pkg.name)};\nexport const o = createObserver({ sink: { send: async (b) => { const e: string = b[0]!.kind; void e; } } });\nexport type R = RequestEvent["request"]["status"];`;
    for (const [ext, module, resolution] of [["mts", "nodenext", "nodenext"], ["cts", "nodenext", "nodenext"], ["ts", "esnext", "bundler"]] as const) {
      fs.writeFileSync(path.join(dir, `consumer.${ext}`), code);
      const out = run(process.execPath, [tsc, "--noEmit", "--strict", "--target", "es2022", "--module", module, "--moduleResolution", resolution, "--types", "node", `consumer.${ext}`], dir);
      expect(out, ext).toBe("");
    }
  }, 60_000);

  it("the Worker snippets compile against Cloudflare's own types", () => {
    expect(run(process.execPath, [tsc, "-p", "test/types/cloudflare"])).toBe("");
  }, 60_000);

  it("bundlers keep the browser script when it is imported for its effect", () => {
    expect(pkg.sideEffects).toContain("./dist/beacon.global.js");
  });

  it("supports the Node versions that are maintained", () => {
    expect(pkg.engines.node).toBe(">=22");
  });
});
