/**
 * Your own backend in one file. It takes deliveries from `webhookSink({ url, secret })`, checks their
 * signature, and writes to the folder DATA:
 *
 *   events-2026-12-24.ndjson   every event, on disk before the sender hears that it has arrived
 *   labels.ndjson              the final labels; a newer line with the same kind and id replaces an older one
 *
 * When it starts, it reads the events of the last two days again, so a restart loses nothing. Run one of
 * these for all events of a site: two of them would each know only half of a visit.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { createLabeler, createSaver } from "@weelkit/agent-telemetry/labels";

const { WEBHOOK_SECRET, PORT = 4000, DATA = "data" } = process.env;
if (!WEBHOOK_SECRET) throw new Error("Set WEBHOOK_SECRET to the secret you gave to webhookSink().");
await mkdir(DATA, { recursive: true });

const eventFile = (ms) => path.join(DATA, `events-${new Date(ms).toISOString().slice(0, 10)}.ndjson`);
/** Files whose last line is known to be complete. A crash or a full disk may have cut it off. */
const whole = new Set();
async function append(file, items) {
  const start = whole.delete(file) ? "" : "\n";
  await appendFile(file, start + items.map((item) => `${JSON.stringify(item)}\n`).join(""), { flush: true });
  whole.add(file);
}

const labeler = createLabeler();
const saveLabels = createSaver((updates) =>
  append(
    path.join(DATA, "labels.ndjson"),
    updates.map(({ kind, id, state, label, referral, event }) => ({
      kind,
      id,
      state,
      ts: event.ts,
      site: event.site,
      path: (event.page ?? event.request).path,
      ...label,
      ...(referral ? { referral } : {}),
    })),
  ),
);
/** What could not be saved is tried again with the next labels, and once a minute. */
const label = (updates) => saveLabels(updates).catch((err) => console.error(`Labels are waiting: ${err.message}`));

for (const day of [2, 1, 0]) {
  const file = eventFile(Date.now() - day * 86_400_000);
  if (!existsSync(file)) continue;
  let batch = [];
  for await (const line of createInterface({ input: createReadStream(file) })) {
    try {
      if (line) batch.push(JSON.parse(line));
    } catch {
      // The line was cut off. The sender got no answer then, and sent it again.
    }
    if (batch.length === 1000) await label(labeler.add(batch.splice(0)));
  }
  await label(labeler.add(batch));
}
setInterval(() => label(labeler.sweep()), 60_000);

function genuine(header, body) {
  const [, t, mac] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? "") ?? [];
  if (!mac || Math.abs(Date.now() / 1000 - t) > 300) return false;
  return timingSafeEqual(Buffer.from(mac, "hex"), createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest());
}

let last = Promise.resolve();
/** One after the other, so that lines never mix. */
const keepEvents = (events) => (last = last.catch(() => {}).then(() => append(eventFile(Date.now()), events)));

async function receive(req, res) {
  let body = "";
  for await (const chunk of req.setEncoding("utf8")) if ((body += chunk).length > 5e6) return res.writeHead(413).end();
  if (!genuine(req.headers["x-telemetry-signature"], body)) return res.writeHead(401).end();
  let events;
  try {
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed?.events)) return res.writeHead(400).end();
    events = parsed.events.map(({ net, ...event }) => {
      const { ip, ...restNet } = net && typeof net === "object" ? net : {};
      return { ...event, net: restNet };
    }); // Addresses are not kept.
  } catch {
    return res.writeHead(400).end();
  }
  if (events.length > 0) await keepEvents(events);
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: events.length, duplicates: 0, rejected: [] }));
  await label(labeler.add(events));
}

http
  .createServer((req, res) => receive(req, res).catch((err) => (console.error(err.message), res.headersSent || res.writeHead(500).end()))) // The sender tries again.
  .listen(PORT, function () {
    console.log(`Waiting for events on port ${this.address().port}`);
  });
