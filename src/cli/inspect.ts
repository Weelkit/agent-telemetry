/**
 * `inspect`: a page on this computer that shows events as they happen and explains each label. It has a
 * small demo site, and can receive the events of your own app while you develop it.
 */

import http from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { agentTelemetry } from "../adapters/node";
import { createLabeler } from "../labels";
import { isLocalHost } from "../options";
import { DEFAULT_IP_SNAPSHOT } from "../registry";
import type { Envelope, TelemetryEvent } from "../types";
import { inspectorPage, shopPage } from "./inspector-page";
import { bold, clean, out, parseUrl, UsageError } from "./output";
import { demoSigner, replay, VISITORS, type Visitor } from "./replay";

export const INSPECT_HELP = `agent-telemetry inspect [options]

Opens a local page that lists requests and page views as they happen, with the reason for every label.

  --port <port>     Default 4111.
  --target <url>    Send the page's sample requests to your own app on this computer.

To see your own app's events, start it with
  WEELKIT_ENDPOINT=http://127.0.0.1:4111/ingest WEELKIT_INGEST_KEY=local`;

const MAX_BODY = 2 * 1024 * 1024;

export async function startInspector({ port = 4111, target }: { port?: number; target?: URL } = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const labeler = createLabeler({ waitMs: 15_000, maxTracked: 500 });
  const watchers = new Set<http.ServerResponse>();
  const sent = new Map<string, string>();

  /** Tells every open page what changed. */
  const publish = () => {
    const changed = [];
    const alive = new Set<string>();
    for (const update of labeler.current()) {
      const key = `${update.kind} ${update.id}`;
      const text = JSON.stringify(update);
      alive.add(key);
      if (sent.get(key) === text) continue;
      sent.set(key, text);
      changed.push(text);
    }
    for (const key of sent.keys()) if (!alive.has(key)) sent.delete(key);
    if (changed.length > 0) for (const res of watchers) res.write(`data: [${changed.join(",")}]\n\n`);
  };
  const receive = (events: readonly TelemetryEvent[]) => {
    labeler.add(events);
    publish();
  };
  const signer = await demoSigner();
  let origin = "";
  let telemetry: ReturnType<typeof agentTelemetry>;

  const server = http.createServer((req, res) => {
    // Another website may point its own name at this address. Then the Host header has that name.
    if (req.headers.host !== new URL(origin).host && req.headers.host !== `localhost:${new URL(origin).port}`) return void res.writeHead(421).end();
    let url: URL;
    try {
      url = new URL(req.url ?? "/", origin);
    } catch {
      return void res.writeHead(400).end(); // `//` is not an address, and any website can send it here.
    }
    const { pathname } = url;
    if (/^\/(?:shop(?:\/|$)|_a\/)/.test(pathname)) {
      return telemetry(req, res, () => {
        const known = ["/shop", "/shop/pricing", "/shop/docs"].includes(pathname);
        res.writeHead(known ? 200 : 404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(shopPage(pathname));
      });
    }
    if (req.method === "GET" && pathname === "/") {
      const nonce = randomBytes(16).toString("base64");
      const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": policy, "cache-control": "no-store" }).end(inspectorPage({ nonce, visitors: VISITORS, origin, target: target?.href }));
    }
    const { origin: from } = req.headers;
    const foreign = (from !== undefined && from !== origin && from !== origin.replace("127.0.0.1", "localhost")) || req.headers["sec-fetch-site"] === "cross-site";
    if (foreign) return void res.writeHead(403).end();
    if (req.method === "GET" && pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`data: [${[...sent.values()].join(",")}]\n\n`);
      watchers.add(res);
      return void res.on("close", () => watchers.delete(res));
    }
    if (req.method === "POST" && pathname === "/replay") {
      const who = url.searchParams.get("as") ?? "";
      if (!Object.hasOwn(VISITORS, who)) return void res.writeHead(400).end("Unknown visitor");
      return void replay(who as Visitor, target ?? new URL("/shop/pricing", origin), signer).then(
        () => res.writeHead(204).end(),
        (err: Error) => res.writeHead(502, { "content-type": "text/plain" }).end(`No answer from ${(target ?? new URL(origin)).host}: ${err.message}`),
      );
    }
    if (req.method === "POST" && pathname === "/ingest") {
      let body = "";
      req.setEncoding("utf8").on("data", (d: string) => {
        body += d;
        if (body.length > MAX_BODY) req.destroy();
      }).on("end", () => {
        try {
          const { v, events } = JSON.parse(body) as Envelope;
          if (v !== 3 || !Array.isArray(events)) throw new Error();
          receive(events);
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: events.length, duplicates: 0, rejected: [] }));
        } catch {
          res.writeHead(400).end("Expected { v: 3, sentAt, events }");
        }
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "EADDRINUSE" ? new UsageError(`Port ${port} is in use. Choose another one with --port.`) : err));
    // Only this computer can connect.
    server.listen(port, "127.0.0.1", resolve);
  });
  const timer = setInterval(() => {
    labeler.sweep();
    publish();
  }, 2000);
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  telemetry = agentTelemetry({
    env: "development",
    siteSecret: randomBytes(32).toString("hex"),
    publicHosts: [origin],
    // Lets a sample request choose its address. Safe only because nobody else can connect.
    trustProxy: 1,
    signers: [signer.entry],
    fetchKeyDirectory: signer.fetchKeyDirectory,
    // A list of one's own has no age, so the sample impostor is exposed however old this package is.
    customIpRanges: { duckduckbot: DEFAULT_IP_SNAPSHOT.feeds.duckduckbot!.cidrs },
    maxBatchSize: 1,
    sink: { send: async (events) => receive(events) },
  });

  return {
    url: origin,
    async close() {
      clearInterval(timer);
      for (const res of watchers) res.end();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await telemetry.shutdown(500);
    },
  };
}

export async function inspect(args: string[]): Promise<number> {
  const { values: v } = parseArgs({ args, options: { port: { type: "string", default: "4111" }, target: { type: "string" } } });
  if (!/^\d+$/.test(v.port)) throw new UsageError(`Not a port: ${clean(v.port)}`);
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`Not a port: ${clean(v.port)}`);
  const target = v.target === undefined ? undefined : parseUrl(v.target);
  if (target && !isLocalHost(target.host)) throw new UsageError("--target must be on this computer, such as http://localhost:3000. To check a public site, use doctor.");
  if (target?.protocol === "https:") throw new UsageError("--target must use http.");
  const inspector = await startInspector({ port, target });
  const stopped = new Promise<void>((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
  });
  out(`Inspector: ${bold(inspector.url)}`);
  out(`To see your own app there, start it with\n  WEELKIT_ENDPOINT=${inspector.url}/ingest WEELKIT_INGEST_KEY=local`);
  out("Press Ctrl+C to stop.");
  await stopped;
  await inspector.close();
  return 0;
}
