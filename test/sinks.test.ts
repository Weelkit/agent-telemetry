/** NDJSON and OpenTelemetry. The other sinks are tested in `delivery.test.ts`. */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resetWarnings } from "../src/detached";
import { labelEvents } from "../src/labels";
import { DeliveryError, ndjsonSink, otlpSink, type RequestEvent } from "../src/index";
import { page, request, T0 } from "./helpers/events";
import { listen } from "./helpers/http";

const ADDRESS = "203.0.113.9";
const bot = request(1, {
  client: { kind: "http_client", evidence: ["known_http_client_ua:hard"], browser: undefined, ua: "GPTBot/1.3" },
  identity: { name: "GPTBot", operator: "openai", class: "ai_training_crawler", status: "claimed", verifiable: true, edgeCheck: { method: "ip_snapshot", result: "no_coverage" } },
  net: { ip: ADDRESS, country: "US", visitorKey: undefined },
} as never);

beforeEach(() => {
  vi.restoreAllMocks();
  resetWarnings();
});

describe("ndjsonSink", () => {
  it("writes lines that the label library reads back, without client addresses", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "telemetry-ndjson-"));
    onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "events.ndjson");
    const sink = ndjsonSink({ write: (lines) => fs.appendFile(file, lines) });
    await sink.send([bot, request(2)]);
    await sink.send([page(2, { page: { interacted: true } })]);
    const text = await fs.readFile(file, "utf8");
    expect(text).not.toContain(ADDRESS);
    expect(bot.net.ip).toBe(ADDRESS); // Other sinks still get it.
    const events = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(events).toHaveLength(3);
    expect(labelEvents(events).map((u) => u.label.label)).toEqual(["ai_training_crawler", "browser_interactive", "browser_interactive"]);
  });
  it("prints one line per event by default", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await ndjsonSink().send([bot, request(2)]);
    expect(log.mock.calls.map(([l]) => JSON.parse(l).eventId)).toEqual([bot.eventId, request(2).eventId]);
  });
  it("a failing write is a failed delivery", async () => {
    await expect(ndjsonSink({ write: async () => { throw new Error("disk full"); } }).send([bot])).rejects.toThrow("disk full");
  });
});

describe("otlpSink", () => {
  const send = async (events: Parameters<ReturnType<typeof otlpSink>["send"]>[0], answer = "{}", status = 200) => {
    let body = "";
    let headers: Record<string, unknown> = {};
    const collector = await listen((req, res) => ((headers = req.headers), req.on("data", (d) => (body += d)).on("end", () => res.writeHead(status, { "content-type": "application/json" }).end(answer))));
    try {
      await otlpSink({ url: `${collector.url}/v1/logs`, headers: { authorization: "Bearer t" }, serviceName: "shop" }).send(events);
    } finally {
      collector.close();
    }
    return { body: JSON.parse(body), headers };
  };
  type Attr = { key: string; value: Record<string, unknown> };
  const flat = (list: Attr[]) => Object.fromEntries(list.map((a) => [a.key, Object.values(a.value)[0]]));

  it("sends OTLP JSON with standard names, and never a client address", async () => {
    const { body, headers } = await send([bot, page(2)]);
    expect(headers).toMatchObject({ "content-type": "application/json", authorization: "Bearer t" });
    const [{ resource, scopeLogs: [{ scope, logRecords }] }] = body.resourceLogs;
    expect(flat(resource.attributes)).toEqual({ "service.name": "shop", "deployment.environment.name": "production" });
    expect(scope.name).toBe("@weelkit/agent-telemetry");
    const [first, second] = logRecords;
    // 64-bit integers are strings in Protobuf's JSON form.
    expect(first).toMatchObject({ timeUnixNano: `${T0}000000`, severityNumber: 9, eventName: "web_agent.request" });
    expect(first.attributes).toContainEqual({ key: "http.response.status_code", value: { intValue: "200" } });
    expect(flat(first.attributes)).toMatchObject({
      "log.record.uid": bot.eventId, "http.request.method": "GET", "url.path": "/pricing", "server.address": "shop.example", "user_agent.original": "GPTBot/1.3",
      "user_agent.synthetic.type": "bot", "web_agent.name": "GPTBot", "web_agent.identity.status": "claimed", "geo.country.iso_code": "US",
    });
    expect(second.eventName).toBe("web_page.view");
    expect(flat(second.attributes)).toMatchObject({ "web_page.interacted": false, "web_page.token_status": "ok" });
    expect(JSON.stringify(body)).not.toContain(ADDRESS);
    // Where a visitor came from, and who reported a page, are there for page events as well.
    const { body: arrivals } = await send([
      request(4, { referral: { source: "chatgpt", via: "marker", paid: true } }),
      page(4, { page: { aiBrowser: "comet" }, referral: { source: "chatgpt", via: "marker", paid: true } }),
      page(5, { page: { automation: 4 }, identity: { name: "Googlebot", operator: "google", class: "search_crawler", status: "verified", verifiable: true, edgeCheck: { method: "ip_snapshot", result: "match" } } }),
    ]);
    const [asked, came, reported] = arrivals.resourceLogs[0].scopeLogs[0].logRecords.map((r: { attributes: Attr[] }) => flat(r.attributes));
    const source = { "web_agent.referral.source": "chatgpt", "web_agent.referral.via": "marker", "web_agent.referral.paid": true };
    expect(asked).toMatchObject(source);
    expect(came).toMatchObject({ ...source, "web_page.ai_browser": "comet" });
    expect(came).not.toHaveProperty(["web_agent.name"]);
    expect(reported).toMatchObject({ "web_agent.name": "Googlebot", "web_agent.operator": "google", "web_agent.class": "search_crawler", "web_agent.identity.status": "verified", "web_agent.identity.method": "ip_snapshot", "user_agent.synthetic.type": "bot" });
    // People get no bot attribute, and unknown values are left out instead of sent as null.
    const { body: person } = await send([request(3, { request: { status: null } }) as RequestEvent]);
    const attributes = flat(person.resourceLogs[0].scopeLogs[0].logRecords[0].attributes);
    expect(attributes).not.toHaveProperty("user_agent.synthetic.type");
    expect(attributes).not.toHaveProperty(["http.response.status_code"]);
  });

  it.each([[429, true], [502, true], [503, true], [504, true], [500, false], [400, false], [401, false]])("answer %i: try again = %s, as the specification says", async (status, retryable) => {
    const failure = await send([bot], "", status).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(DeliveryError);
    expect((failure as DeliveryError).retryable).toBe(retryable);
  });

  it("says so when the collector refuses single records", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await send([bot], '{"partialSuccess":{"rejectedLogRecords":"1","errorMessage":"too\\u001b[2J old"}}');
    expect(warn).toHaveBeenCalledWith("[agent-telemetry] The collector refused 1 record(s): too [2J old");
  });
});
