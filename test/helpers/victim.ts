import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export interface Victim {
  port: number;
  events: Array<Record<string, unknown>>;
  child: ChildProcess;
  exited: () => boolean;
  stderr: () => string;
  stop: () => void;
}

/** Starts `test/fixtures/victim.mjs` as its own process, so a crash is a real process exit. */
export function startVictim(kind: string, mode = ""): Promise<Victim> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(__dirname, "../fixtures/victim.mjs"), kind, mode], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const events: Array<Record<string, unknown>> = [];
    let err = "";
    let gone = false;
    let buf = "";
    let started = false;
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("exit", (code) => {
      gone = true;
      if (!started) reject(new Error(`victim ${kind} exited early (${code}): ${err}`));
    });
    child.stdout.on("data", (d) => {
      buf += String(d);
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        buf = buf.slice(nl + 1);
        if (!started && typeof msg.port === "number") {
          started = true;
          resolve({ port: msg.port, events, child, exited: () => gone, stderr: () => err, stop: () => child.kill("SIGKILL") });
        } else {
          events.push(msg);
        }
      }
    });
  });
}

export async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}
