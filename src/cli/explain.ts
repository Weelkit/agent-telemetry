/** `explain`: how a request would be labelled, and why. From flags, from a HAR file or from an access log. */

import fs from "node:fs";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { explainRequest } from "../observer";
import { normalizeClientIp } from "../cidr";
import type { ExplainTrace, ObserverOptions, TrustedPlatformContext } from "../types";
import { bold, clean, dim, out, parseHeaders, parseUrl, UsageError } from "./output";

export const EXPLAIN_HELP = `agent-telemetry explain <url> [options]      one request, described by you
agent-telemetry explain --har <file>         every request in a HAR file from a browser
agent-telemetry explain --log <file>         an access log in "combined" format ("-" reads standard input)

  -H, --header "Name: value"   A request header. Repeat it for more.
  -X, --method <method>        Default GET.
  --ip <address>               Client address, to check it against the bundled crawler lists.
  --status <code>              Status of the response, or "null". Default 200.
  --content-type <type>        Content type of the response. Default: guessed from the path.
  --public-host <host>         Your own host, needed to verify signatures. Repeat it for more.
  --fetch                      Really send the request, and use the real status and content type.
  --json                       Print JSON.

Without --fetch nothing is sent anywhere.`;

const num = (v: string | undefined): number | null => {
  if (v === "null") return null;
  const n = v === undefined ? 200 : v.trim() === "" ? NaN : Number(v);
  if (!Number.isInteger(n) || n < 100 || n > 599) throw new UsageError(`Not a status: ${clean(v!)}`);
  return n;
};

export async function explain(args: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      header: { type: "string", short: "H", multiple: true },
      method: { type: "string", short: "X", default: "GET" },
      ip: { type: "string" },
      status: { type: "string" },
      "content-type": { type: "string" },
      "public-host": { type: "string", multiple: true },
      fetch: { type: "boolean", default: false },
      har: { type: "string" },
      log: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  if (positionals.length > 1) throw new UsageError(`One address at a time. Not understood: ${clean(positionals[1]!)}`);
  const modes = Number(v.har !== undefined) + Number(v.log !== undefined) + Number(positionals.length > 0);
  if (modes > 1) throw new UsageError("Choose one input: a URL, --har <file>, or --log <file>.");
  if (v.har !== undefined && !v.har.trim()) throw new UsageError("Which HAR file? Pass --har <file>.");
  if (v.log !== undefined && !v.log.trim()) throw new UsageError("Which log file? Pass --log <file>.");
  if (v["content-type"] !== undefined && !v["content-type"].trim()) throw new UsageError("Not a content type.");
  if (v["public-host"]?.some((h) => !h.trim())) throw new UsageError("Not a public host.");
  if (!v.method.trim()) throw new UsageError("Not a method.");

  const options: ObserverOptions = { publicHosts: v["public-host"], trackApi: true };
  if (v.log !== undefined) return explainLog(v.log, options, v.json);
  if (v.har !== undefined) return explainHar(v.har, options, v.json);

  const url = parseUrl(positionals[0]);
  const headers = parseHeaders(v.header);
  if (v.ip !== undefined && (!v.ip.trim() || !normalizeClientIp(v.ip))) throw new UsageError(`Not an address: ${clean(v.ip)}`);
  const platform: TrustedPlatformContext = { platform: "generic", ...(v.ip ? { clientIp: v.ip } : {}) };
  const method = v.method.toUpperCase();
  let status = num(v.status);
  let contentType = v["content-type"] ?? null;
  if (v.fetch) {
    if (method !== "GET" && method !== "HEAD") throw new UsageError("--fetch sends only GET and HEAD.");
    try {
      const res = await fetch(url, { method, headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
      void res.body?.cancel();
      status = res.status;
      contentType = res.headers.get("content-type");
    } catch (err) {
      const detail = err instanceof Error ? ((err.cause as { code?: string } | undefined)?.code ?? err.message) : "error";
      process.stderr.write(`Could not fetch ${clean(url.href)}: ${clean(detail)}\n`);
      return 1;
    }
  }
  const trace = await explainRequest({ method, url: url.href, headers }, { ...options, status, contentType, platform });
  if (v.json) return out(JSON.stringify(trace, null, 2)), 0;

  out(dim(v.fetch ? `Sent. The server answered ${status} ${clean(contentType ?? "without a content type")}.` : `Simulated: nothing was sent, and status ${status} is ${v.status ? "yours" : "assumed"}. Use --fetch to ask the real server.`));
  out();
  for (const { rule, summary, evidenceAdded } of trace.steps) out(`${bold(rule)}  ${clean(summary)}${evidenceAdded.length > 0 ? dim(`  [${evidenceAdded.join(" ")}]`) : ""}`);
  out();
  if (!trace.event) return out(`Not recorded: ${trace.dropReason}`), 0;
  out(JSON.stringify(trace.event, null, 2));
  return 0;
}

interface Tally {
  who: string;
  requests: number;
  paths: Map<string, number>;
}

/** One line per visitor type, most requests first. */
function summarize(traces: Iterable<[string, ExplainTrace]>, tallies: Map<string, Tally>): void {
  for (const [path, trace] of traces) {
    const { event } = trace;
    const who = !event ? `(not recorded: ${trace.dropReason})` : event.identity ? `${event.identity.name}, ${event.identity.status}` : event.hint;
    const tally = tallies.get(who) ?? { who, requests: 0, paths: new Map() };
    tallies.set(who, tally);
    tally.requests++;
    const key = event?.request.path ?? path;
    if (tally.paths.has(key) || tally.paths.size < 10_000) tally.paths.set(key, (tally.paths.get(key) ?? 0) + 1);
  }
}

function print(tallies: Map<string, Tally>, json: boolean, notes: string[]): number {
  const rows = [...tallies.values()].sort((a, b) => b.requests - a.requests).map((t) => ({ who: t.who, requests: t.requests, topPath: [...t.paths].sort((a, b) => b[1] - a[1])[0]![0] }));
  if (json) return out(JSON.stringify({ rows, notes }, null, 2)), 0;
  const width = Math.max(3, ...rows.map((r) => r.who.length));
  out(bold(`${"who".padEnd(width)}  requests  most wanted`));
  for (const r of rows) out(`${clean(r.who).padEnd(width)}  ${String(r.requests).padStart(8)}  ${clean(r.topPath, 80)}`);
  out();
  for (const note of notes) out(dim(note));
  return 0;
}

const NOTHING_SENT = "Read from a file. Nothing was sent.";

async function explainHar(file: string, options: ObserverOptions, json: boolean): Promise<number> {
  interface Entry {
    request: { method: string; url: string; headers: Array<{ name: string; value: string }> };
    response: { status: number; content?: { mimeType?: string } };
  }
  let entries: Entry[] | undefined;
  try {
    if (!fs.statSync(file).isFile()) throw new Error("not a regular file");
    entries = (JSON.parse(fs.readFileSync(file, "utf8")) as { log?: { entries?: Entry[] } }).log?.entries;
  } catch (err) {
    throw new UsageError(`Cannot read ${clean(file)}: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  if (!Array.isArray(entries)) throw new UsageError(`${clean(file)} is not a HAR file.`);
  const tallies = new Map<string, Tally>();
  let skipped = 0;
  for (const entry of entries) {
    try {
      const { request, response } = entry;
      const headers = new Headers();
      for (const { name, value } of request.headers) if (!name.startsWith(":")) headers.append(name, value);
      const url = new URL(request.url);
      const rawStatus = response?.status;
      const status =
        typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
          ? rawStatus
          : rawStatus === 0 || rawStatus == null
            ? null
            : (() => { throw new Error(); })();
      const trace = await explainRequest({ method: request.method, url: url.href, headers }, { ...options, status, contentType: response.content?.mimeType ?? null });
      summarize([[url.pathname, trace]], tallies);
    } catch {
      skipped++;
    }
  }
  return print(tallies, json, [NOTHING_SENT, ...(skipped ? [`${skipped} entries could not be read.`] : [])]);
}

const COMBINED = /^(\S+) \S+ \S+ \[[^\]]*\] "([A-Z]+) ([^" ]+)[^"]*" (\d{3}) \S+(?: "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)")?/;

async function explainLog(file: string, options: ObserverOptions, json: boolean): Promise<number> {
  if (file !== "-") {
    if (!fs.existsSync(file)) throw new UsageError(`No such file: ${clean(file)}`);
    try {
      if (!fs.statSync(file).isFile()) throw new UsageError(`Not a file: ${clean(file)}`);
    } catch (err) {
      if (err instanceof UsageError) throw err;
      throw new UsageError(`Cannot read ${clean(file)}: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }
  const tallies = new Map<string, Tally>();
  let skipped = 0;
  const input = file === "-" ? process.stdin : fs.createReadStream(file);
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const m = COMBINED.exec(line);
    try {
      if (!m) throw new Error();
      const [, ip, method, target, status, referer, userAgent] = m;
      const code = Number(status);
      if (!Number.isInteger(code) || code < 100 || code > 599) throw new Error();
      const headers = new Headers();
      if (userAgent && userAgent !== "-") headers.set("user-agent", userAgent);
      if (referer && referer !== "-") headers.set("referer", referer);
      const safeTarget = target!.startsWith("//") ? `/${target!.replace(/^\/+/, "")}` : target!;
      const url = new URL(safeTarget, "https://log.invalid");
      const trace = await explainRequest({ method: method!, url: url.href, headers }, { ...options, status: code, platform: { platform: "generic", clientIp: ip } });
      summarize([[url.pathname, trace]], tallies);
    } catch {
      skipped++;
    }
  }
  if (tallies.size === 0) throw new UsageError(`No line of ${clean(file)} is in "combined" format (address, time, request, status, size, referrer, user agent).`);
  return print(tallies, json, [
    NOTHING_SENT,
    "Logs lack the headers that show a browser, so people appear as \"unknown\" here.",
    "Addresses are checked against the lists of today, which may differ from those on the day of the request.",
    ...(skipped ? [`${skipped} line(s) could not be read.`] : []),
  ]);
}
