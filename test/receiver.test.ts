/** `examples/receiver` as its own process, with the built package. A crash and a full disk must not cost an event. */

import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, request } from "./helpers/events";
import { until } from "./helpers/victim";

const SECRET = "webhook-secret-0123456789abcdef";
let dir: string;
let data: string;
let running: ChildProcess[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-receiver-"));
  data = path.join(dir, "data");
  fs.mkdirSync(path.join(dir, "node_modules/@weelkit"), { recursive: true });
  fs.symlinkSync(path.resolve(__dirname, ".."), path.join(dir, "node_modules/@weelkit/agent-telemetry"));
  fs.copyFileSync(path.resolve(__dirname, "../examples/receiver/receiver.js"), path.join(dir, "receiver.mjs"));
});
afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  running = [];
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start() {
  const child = spawn(process.execPath, ["receiver.mjs"], { cwd: dir, env: { PATH: process.env.PATH, WEBHOOK_SECRET: SECRET, PORT: "0", DATA: data }, stdio: ["ignore", "pipe", "pipe"] });
  running.push(child);
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (out += String(d)));
  await until(() => /on port \d+/.test(out), 10_000);
  const port = /on port (\d+)/.exec(out)?.[1];
  if (!port) throw new Error(out);
  return {
    send: async (events: unknown[], secret = SECRET) => {
      const body = JSON.stringify({ v: 3, events });
      const t = Math.floor(Date.now() / 1000);
      const signature = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
      return (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body, headers: { "x-telemetry-signature": signature } })).status;
    },
    sendRaw: async (body: string, secret = SECRET) => {
      const t = Math.floor(Date.now() / 1000);
      const signature = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
      return (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body, headers: { "x-telemetry-signature": signature } })).status;
    },
    crash: () => new Promise((r) => (child.once("exit", r), child.kill("SIGKILL"))),
  };
}
const lines = (file: RegExp) =>
  (fs.existsSync(data) ? fs.readdirSync(data) : []).filter((f) => file.test(f)).flatMap((f) => fs.readFileSync(path.join(data, f), "utf8").split("\n").filter(Boolean));
/** The newest label of each id. */
const labels = () => Object.fromEntries(lines(/^labels/).map((l) => JSON.parse(l) as { kind: string; id: string; label: string }).map((l) => [`${l.kind} ${l.id}`, l.label]));
/** Now, because the receiver forgets what is older than two days. */
const today = <T extends object>(e: T): T => ({ ...e, ts: new Date().toISOString() });

describe("examples/receiver", () => {
  it("joins a request from before a crash with a page event from after it", async () => {
    const [landing, view] = [today(request(1, { net: { ip: "203.0.113.9" } as never })), today(page(1, { page: { interacted: true } }))];
    const first = await start();
    expect(await first.send([landing], "wrong-secret")).toBe(401);
    expect(await first.send([landing])).toBe(200);
    // Accepted means on disk. No label exists yet, because the page event may still come.
    expect(lines(/^events/)).toHaveLength(1);
    expect(lines(/^events/)[0]).not.toContain("203.0.113.9");
    expect(labels()).toEqual({});
    await first.crash();
    // The power went while a line was being written.
    fs.appendFileSync(path.join(data, fs.readdirSync(data).find((f) => f.startsWith("events"))!), '{"v":3,"kind":"requ');

    const second = await start();
    expect(await second.send([view])).toBe(200);
    await until(() => Object.keys(labels()).length === 2);
    expect(Object.values(labels())).toEqual(["browser_interactive", "browser_interactive"]);
    await second.crash();

    // The event after the broken line can be read, too.
    fs.rmSync(path.join(data, "labels.ndjson"));
    await start();
    await until(() => Object.keys(labels()).length === 2);
    expect(Object.values(labels())).toEqual(["browser_interactive", "browser_interactive"]);
  }, 30_000);

  it("answers 500 while events cannot be written, and saves labels later when only they cannot", async () => {
    const r = await start();
    // A folder in the place of the file: writing fails, as it does on a full disk.
    const eventsFile = path.join(data, `events-${new Date().toISOString().slice(0, 10)}.ndjson`);
    const labelsFile = path.join(data, "labels.ndjson");
    fs.mkdirSync(eventsFile);
    const bot = (n: number) => today(request(n, { client: { kind: "http_client" }, tokenId: null } as never));
    expect(await r.send([bot(1)])).toBe(500);
    fs.rmdirSync(eventsFile);

    fs.mkdirSync(labelsFile);
    expect(await r.send([bot(1)])).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.rmdirSync(labelsFile);
    expect(await r.send([bot(2)])).toBe(200);
    await until(() => Object.keys(labels()).length === 2);
    expect(Object.values(labels())).toEqual(["automation", "automation"]);
  }, 30_000);

  it("persists referral in labels.ndjson and returns 400 on malformed JSON after valid signature", async () => {
    const r = await start();
    expect(await r.sendRaw("{not-json")).toBe(400);
    expect(await r.sendRaw(JSON.stringify({ v: 3 }))).toBe(400);
    const referral = { source: "chatgpt", via: "referrer" } as const;
    expect(await r.send([today(request(1, { referral })), today(page(1, { page: { interacted: true }, referral }))])).toBe(200);
    await until(() => Object.keys(labels()).length === 2);
    const rows = lines(/^labels/).map((l) => JSON.parse(l) as { referral?: { source: string } });
    expect(rows.every((row) => row.referral?.source === "chatgpt")).toBe(true);
  }, 30_000);
});
