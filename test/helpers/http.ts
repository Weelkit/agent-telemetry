import http from "node:http";
import type { AddressInfo } from "node:net";
import type { TelemetryEvent, TelemetrySink } from "../../src/index";

/** At least 32 bytes, as required. */
export const SECRET = "0123456789abcdef0123456789abcdef";

export const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
/** What a browser sends when somebody opens a page. */
export const NAVIGATION = {
  "user-agent": CHROME_UA,
  accept: "text/html,application/xhtml+xml",
  "accept-language": "en-US,en;q=0.9",
  "sec-fetch-site": "none",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
};

export function collect(): { events: TelemetryEvent[]; sink: TelemetrySink } {
  const events: TelemetryEvent[] = [];
  return { events, sink: { async send(batch) { events.push(...batch); } } };
}

/** What the browser script would post. */
export function snapshot(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 2, q: 0, n: "abcdefghijkl", p: "/pricing", y: "navigate", vis: 1000, sd: 25, li: 1, at: 0, ...over });
}

export async function listen(handler: http.RequestListener): Promise<{ port: number; url: string; close: () => void }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { port, url: `http://127.0.0.1:${port}`, close: () => (server.closeAllConnections(), server.close()) };
}

/** `fetch` adds headers of its own and refuses to set Host; this sends exactly what it is given. */
export function rawRequest(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}
