/** Final labels. The cases are written to `schema/label-cases.json`, so a backend in any language can run them too. */

import { describe, expect, it } from "vitest";
import { createLabeler, createSaver, describeVisitor, labelEvents, labelRequest, mergePages, type FinalLabel, type LabelerOptions, type LabelUpdate } from "../src/labels";
import type { Identity, RequestEvent, TelemetryEvent } from "../src/schema";
import { at, id, page, request, T0, tokenId } from "./helpers/events";
import { problems } from "./helpers/schema";

const MIN = 60_000;
const bot = (status: "verified" | "claimed" | "mismatch", method: "none" | "ip_snapshot" | "signature" | "platform", result: string, over = {}) =>
  ({ identity: { name: "GPTBot", operator: "openai", class: "ai_training_crawler", status, verifiable: true, edgeCheck: { method, result }, ...over }, client: { kind: "unknown", evidence: [], browser: undefined }, tokenId: null }) as never;
const http = { client: { kind: "http_client", evidence: ["ua_http_library:hard"], browser: undefined }, tokenId: null } as never;
const signature = (nonce: string) => ({ outcome: "verified", nonce, authority: "shop.example", keyThumbprint: "thumb", expires: T0 / 1000 + 300, sigHash: "h" }) as never;

const fromChatGpt = { source: "chatgpt", via: "referrer" } as const;
const agent = (status: "verified" | "claimed" | "mismatch", method: "none" | "ip_snapshot" | "signature" | "platform", over = {}) =>
  ({ name: "ChatGPT agent", operator: "openai", class: "ai_agent", status, verifiable: false, edgeCheck: { method, result: status === "verified" ? "match" : status === "claimed" ? "not_run" : "miss" }, ...over }) as Identity;
/** Visits of which the first `seen` have a page event. */
const visits = (asked: number, seen: number) => Array.from({ length: asked }, (_, i) => [request(9000 + i), ...(i < seen ? [page(9000 + i, { page: { interacted: true } })] : [])]).flat();
/** This site's browser script demonstrably works. */
const busySite = visits(20, 20);
const DAY = 86_400;
const token1 = tokenId(1);

interface Case {
  name: string;
  options?: Pick<LabelerOptions, "maxPagesPerVisitor">;
  events: TelemetryEvent[];
  /** One per event id or page instance, in order. Events of `busySite` are not listed. */
  expect: string[];
}

const CASES: Case[] = [
  { name: "a proven crawler", events: [request(1, bot("verified", "ip_snapshot", "match"))], expect: ["ai_training_crawler verified: address"] },
  { name: "a signed agent", events: [request(1, { ...(bot("verified", "signature", "match") as object), signature: signature("n1") })], expect: ["ai_training_crawler verified: signature"] },
  { name: "a broken signature on a claimed signer", events: [request(1, { ...(bot("claimed", "signature", "invalid") as object), signature: { outcome: "invalid", reason: "signature-mismatch", signer: "https://chatgpt.com" } as never })], expect: ["ai_training_crawler weak: claimed_only"] },
  { name: "a signature deferred because keys could not be fetched", events: [request(1, { ...(bot("claimed", "signature", "deferred") as object), signature: { outcome: "unverified", reason: "directory-unavailable", signer: "https://chatgpt.com" } as never })], expect: ["ai_training_crawler weak: claimed_only"] },
  { name: "verified signature wins when platform and User-Agent disagree", events: [request(1, { ...(bot("verified", "signature", "match") as object), signature: signature("n1"), uaClaim: "Googlebot", conflicts: ["ua_vs_signature"], platform: { platform: "cloudflare", channel: "in_process", bot: { status: "verified", name: "GPTBot" } } as never })], expect: ["ai_training_crawler verified: signature"] },
  { name: "the same signature at two distinct timestamps", events: [request(1, { ...(bot("verified", "signature", "match") as object), signature: signature("n-ts") }, 0), request(2, { ...(bot("verified", "signature", "match") as object), signature: signature("n-ts") }, 5)], expect: ["ai_training_crawler verified: signature", "ai_training_crawler weak: claimed_only signature_replayed"] },
  { name: "a crawler proven by the platform", events: [request(1, bot("verified", "platform", "match"))], expect: ["ai_training_crawler verified: platform"] },
  { name: "the same signature twice", events: [1, 2].map((n) => request(n, { ...(bot("verified", "signature", "match") as object), signature: signature("n1") })), expect: ["ai_training_crawler verified: signature", "ai_training_crawler weak: claimed_only signature_replayed"] },
  { name: "a crawler on an address list from 91 days ago", events: [request(1, bot("verified", "ip_snapshot", "match", { edgeCheck: { method: "ip_snapshot", result: "match", snapshotAgeSec: 91 * DAY } }))], expect: ["ai_training_crawler strong: address old_list"] },
  { name: "an impostor", events: [request(1, bot("mismatch", "ip_snapshot", "miss"))], expect: ["automation strong: spoofed_identity"] },
  { name: "a browser with a crawler's name", events: [request(1, { ...(bot("mismatch", "ip_snapshot", "miss") as object), client: { kind: "browser" } })], expect: ["unknown weak: spoofed_identity"] },
  { name: "a person with a crawler's name", events: [request(1, { ...(bot("mismatch", "ip_snapshot", "miss") as object), client: { kind: "browser" }, tokenId: token1 }), page(1, { page: { interacted: true, automation: 4 }, binding: { edgeKind: "automated" } })], expect: ["browser_interactive moderate: input spoofed_identity", "browser_interactive moderate: input spoofed_identity @headline"] },
  { name: "an interactive browser carrying an unverifiable self-named bot token", events: [request(1, { identity: { name: "some-bot", operator: "unknown", class: "other_bot", status: "claimed", verifiable: false, edgeCheck: { method: "none", result: "not_run" } }, client: { kind: "browser" } }), page(1, { page: { interacted: true } })], expect: ["browser_interactive moderate: input spoofed_identity", "browser_interactive moderate: input spoofed_identity @headline"] },
  { name: "a crawler nobody can check, with an HTTP library", events: [request(1, { ...(bot("claimed", "none", "not_run") as object), client: { kind: "http_client" } })], expect: ["ai_training_crawler weak: claimed_only"] },
  { name: "a crawler nobody can check", events: [request(1, bot("claimed", "ip_snapshot", "no_coverage"))], expect: ["ai_training_crawler weak: claimed_only"] },
  { name: "a headless browser at the edge", events: [request(1, { client: { kind: "automated_browser" } })], expect: ["automation strong: declared_automation"] },
  { name: "curl", events: [request(1, http)], expect: ["automation strong: http_library"] },
  { name: "an MCP client", events: [request(1, { ...(http as object), request: { surface: "mcp", method: "POST", outcome: "resource" } })], expect: ["mcp_client strong: mcp"] },
  { name: "an MCP tool call", events: [request(1, { ...(http as object), request: { surface: "mcp", method: "POST", outcome: "resource" }, mcp: { method: "tools/call", tool: "search_docs" } })], expect: ["mcp_client strong: mcp"] },
  { name: "a browser at the MCP address", events: [request(1, { request: { surface: "mcp", outcome: "resource" }, tokenId: null })], expect: ["unknown weak: "] },
  { name: "a visit with input", events: [request(1), page(1, { page: { interacted: true } })], expect: ["browser_interactive strong: input", "browser_interactive strong: input @headline"] },
  { name: "a page view whose response status was unknown at the proxy", events: [request(1, { request: { status: null } }), page(1, { page: { interacted: true }, binding: { statusUnknown: true } })], expect: ["browser_interactive strong: input", "browser_interactive strong: input @headline"] },
  { name: "a visit without input", events: [request(1), page(1)], expect: ["browser_no_input moderate: no_input", "browser_no_input moderate: no_input @headline"] },
  { name: "input reported in a later snapshot, delivered first", events: [request(1), page(1, { page: { seq: 1, interacted: true, visibleMs: 10000 } }), page(1)], expect: ["browser_interactive strong: input", "browser_interactive strong: input @headline"] },
  { name: "every event delivered twice", events: [request(1), request(1), page(1), page(1), page(1, { page: { seq: 1, interacted: true } }), page(1, { page: { seq: 1, interacted: true } })], expect: ["browser_interactive strong: input", "browser_interactive strong: input @headline"] },
  { name: "a phone that changed networks before the page event", events: [request(1), page(1, { page: { interacted: true }, binding: { sameClient: false } })], expect: ["unknown weak: client_changed", "browser_interactive moderate: input client_changed @headline"] },
  { name: "the same without input", events: [request(1), page(1, { binding: { sameClient: false } })], expect: ["unknown weak: client_changed", "browser_no_input moderate: no_input client_changed @headline"] },
  { name: "a phone that changed networks between two snapshots", events: [request(1), page(1), page(1, { page: { seq: 1, interacted: true }, binding: { sameClient: false }, net: { visitorKey: "k_visitor0002" } })], expect: ["browser_interactive strong: input", "browser_interactive strong: input @headline"] },
  { name: "an old browser", events: [request(1, { client: { kind: "unknown" }, hint: "unknown" }), page(1, { page: { interacted: true }, binding: { edgeKind: "unknown" } })], expect: ["browser_interactive moderate: input unsure_at_edge", "browser_interactive moderate: input unsure_at_edge @headline"] },
  { name: "an old phone whose page event never came is not called anything", events: [...busySite, request(1, { client: { kind: "unknown", evidence: ["insufficient_browser_evidence:weak"], browser: undefined }, hint: "unknown" })], expect: ["unknown weak: "] },
  { name: "a page view whose request event never came", events: [page(1, { page: { interacted: true, nav: "prerender" }, binding: { speculative: true } })], expect: ["browser_interactive strong: input @headline"] },
  { name: "webdriver says so in the page", events: [request(1), page(1, { page: { automation: 1, interacted: true } })], expect: ["automation strong: declared_automation", "automation strong: declared_automation @headline"] },
  { name: "headless brand in Client Hints says so in the page", events: [request(1), page(1, { page: { automation: 2, interacted: true } })], expect: ["automation strong: declared_automation", "automation strong: declared_automation @headline"] },
  { name: "Googlebot runs the script", events: [request(1, { ...(bot("verified", "ip_snapshot", "match") as object), tokenId: "token00000000001" }), page(1, { binding: { edgeKind: "automated" } })], expect: ["ai_training_crawler verified: address", "ai_training_crawler verified: address @headline"] },
  { name: "a proven crawler whose browser says webdriver", events: [request(1, { ...(bot("verified", "ip_snapshot", "match") as object), tokenId: token1 }), page(1, { page: { automation: 5 }, binding: { edgeKind: "automated" } })], expect: ["ai_training_crawler verified: address", "ai_training_crawler verified: address @headline"] },
  { name: "curl posts a page event with the token of a cached page", events: [request(1), page(1, { page: { interacted: true, automation: 4 }, binding: { sameClient: false } })], expect: ["unknown weak: client_changed", "automation strong: declared_automation @headline"] },
  { name: "curl's token, posted by curl", events: [page(1, { page: { interacted: true }, binding: { edgeKind: "automated" } })], expect: ["automation strong: declared_automation @headline"] },
  { name: "a cached page that a crawler had asked for first accuses nobody", events: [page(1, { page: { interacted: true }, binding: { edgeKind: "automated", sameClient: false } })], expect: ["browser_interactive moderate: input client_changed @headline"] },
  { name: "a scraper fills the cache and people read the copy", events: [request(1), ...[1, 2].map((n) => page(n, { page: { interacted: true }, binding: { tokenId: token1, sameClient: false }, net: { visitorKey: `k_visitor100${n}` } }))], expect: ["unknown weak: client_changed", ...Array(2).fill("browser_interactive moderate: input client_changed shared_token @headline")] },
  { name: "the same where the server knows no address", events: [request(1), ...[1, 2].map((n) => page(n, { page: { interacted: true }, binding: { tokenId: token1, sameClient: undefined }, net: { visitorKey: undefined } }))], expect: ["unknown weak: shared_token", ...Array(2).fill("browser_interactive moderate: input client_unchecked shared_token @headline")] },
  { name: "somebody sends a page id with the token of a cached page, and then with one of their own", events: [request(1), page(1, { page: { interacted: true } }), page(2, { binding: { tokenId: token1, sameClient: false } }), page(2, { page: { seq: 1, automation: 1 }, binding: { tokenId: tokenId(2), sameClient: true } })], expect: ["browser_interactive strong: input shared_token", "browser_interactive strong: input shared_token @headline", "automation strong: declared_automation @headline"] },
  { name: "a cached page that a script had asked for, behind a proxy nobody configured", events: [request(1, { ...(http as object), tokenId: "token00000000001" }), page(1, { page: { interacted: true }, binding: { edgeKind: "automated", sameClient: undefined } })], expect: ["automation strong: http_library", "unknown weak: client_unchecked @headline"] },
  { name: "a headless browser reads a page that a person had put into the cache", events: [request(1), page(1, { page: { automation: 1 }, binding: { sameClient: false } })], expect: ["unknown weak: client_changed", "automation strong: declared_automation @headline"] },
  { name: "the same, after the person's own page event", events: [request(1), page(1, { page: { interacted: true } }), page(2, { page: { automation: 1 }, binding: { tokenId: "token00000000001", sameClient: false } })], expect: ["browser_interactive strong: input shared_token", "browser_interactive strong: input shared_token @headline", "automation strong: declared_automation @headline"] },
  { name: "a visit with input on a server that does not know the address", events: [request(1), page(1, { page: { interacted: true }, binding: { sameClient: undefined } })], expect: ["browser_interactive moderate: input client_unchecked", "browser_interactive moderate: input client_unchecked @headline"] },
  { name: "no token", events: [page(1, { page: { interacted: true }, binding: { status: "absent", tokenId: undefined, edgeKind: undefined, sameClient: undefined, samePath: undefined } })], expect: ["browser_interactive weak: input no_token @unbound"] },
  { name: "a server without a site secret", events: [page(1, { binding: { status: "unchecked", tokenId: undefined, edgeKind: undefined, sameClient: undefined, samePath: undefined } })], expect: ["browser_no_input weak: no_input no_token @unbound"] },
  { name: "the browser's own copy of the page", events: [page(1, { page: { interacted: true, cached: true }, binding: { status: "absent", tokenId: undefined, edgeKind: undefined, sameClient: undefined, samePath: undefined } })], expect: ["browser_interactive weak: input browser_cache @unbound"] },
  { name: "a page that a CDN has kept for a week", events: [1, 2].map((n) => page(n, { page: { interacted: n === 1 }, binding: { status: "expired", tokenId: undefined, ageSec: 7 * DAY, sameClient: false }, net: { visitorKey: `k_visitor100${n}` } })), expect: ["browser_interactive moderate: input client_changed expired_token @headline", "browser_no_input moderate: no_input client_changed expired_token @headline"] },
  { name: "a forged token", events: [page(1, { page: { interacted: true }, binding: { status: "bad", tokenId: undefined } })], expect: ["unknown weak: bad_token @suspect"] },
  { name: "an error page", events: [page(1, { page: { interacted: true }, binding: { errorPage: true } })], expect: ["browser_interactive strong: input @error_page"] },
  { name: "a single-page app that was entered on an error page", events: [page(1, { binding: { errorPage: true } }), page(2, { page: { nav: "spa", interacted: true, path: "/" }, binding: { tokenId: token1, errorPage: true, samePath: false } })], expect: ["browser_no_input moderate: no_input @error_page", "browser_interactive strong: input @headline"] },
  { name: "a page in a frame", events: [page(1, { page: { embedded: true } })], expect: ["browser_no_input moderate: no_input @embedded"] },
  { name: "a visitor from ChatGPT", events: [request(1, { referral: fromChatGpt }), page(1, { page: { interacted: true }, referral: fromChatGpt })], expect: ["browser_interactive strong: input < chatgpt", "browser_interactive strong: input @headline < chatgpt"] },
  { name: "a visitor from an advertisement in ChatGPT, whose request event never came", events: [page(1, { referral: { source: "chatgpt", via: "marker", paid: true } })], expect: ["browser_no_input moderate: no_input @headline < chatgpt paid"] },
  { name: "a visitor from ChatGPT gets a page that somebody from Claude had put into the cache", events: [request(1, { referral: { source: "claude", via: "referrer" } }), page(1, { page: { interacted: true }, binding: { sameClient: false }, referral: fromChatGpt }), page(2, { page: { interacted: true }, binding: { tokenId: token1, sameClient: false } })], expect: ["unknown weak: client_changed < claude", "browser_interactive moderate: input client_changed shared_token @headline < chatgpt", "browser_interactive moderate: input client_changed shared_token @headline"] },
  { name: "a site that removes the tag from its address before the script runs", events: [request(1, { referral: { source: "chatgpt", via: "utm" } }), page(1), page(2, { page: { nav: "spa", path: "/b" }, binding: { tokenId: token1, samePath: false } })], expect: ["browser_no_input moderate: no_input < chatgpt", "browser_no_input moderate: no_input @headline < chatgpt", "browser_no_input moderate: no_input @headline"] },
  { name: "a page from ChatGPT that is loaded again is one arrival", events: [request(1, { referral: fromChatGpt }), page(1, { referral: fromChatGpt }), request(2, { referral: fromChatGpt }), page(2, { page: { nav: "reload" } }), request(3, { referral: fromChatGpt }), page(3, { page: { nav: "back_forward" } })], expect: ["browser_no_input moderate: no_input < chatgpt", "browser_no_input moderate: no_input", "browser_no_input moderate: no_input", "browser_no_input moderate: no_input @headline < chatgpt", "browser_no_input moderate: no_input @headline", "browser_no_input moderate: no_input @headline"] },
  { name: "a driven browser opens a link from ChatGPT", events: [request(1, { referral: fromChatGpt }), page(1, { page: { automation: 1, interacted: true } })], expect: ["automation strong: declared_automation", "automation strong: declared_automation @headline"] },
  { name: "Googlebot runs the script of a page that a person had put into the cache", events: [request(1), page(1, { page: { automation: 4 }, binding: { sameClient: false }, net: {}, identity: agent("verified", "ip_snapshot", { name: "Googlebot", operator: "google", class: "search_crawler", verifiable: true }) })], expect: ["unknown weak: client_changed", "search_crawler verified: address @headline"] },
  { name: "an agent that signs only what its page sends", events: [request(1), page(1, { page: { interacted: true, automation: 4 }, net: {}, identity: agent("verified", "signature") })], expect: ["ai_agent verified: signature", "ai_agent verified: signature @headline"] },
  { name: "an agent that signs only its request", events: [request(1, { identity: agent("verified", "signature"), net: { visitorKey: undefined } }), page(1, { page: { interacted: true }, binding: { edgeKind: "automated" } })], expect: ["ai_agent verified: signature", "ai_agent verified: signature @headline"] },
  { name: "an agent that names itself in the page event, on a page nobody made a token for", events: [page(1, { page: { interacted: true, automation: 4 }, net: {}, binding: { status: "absent", tokenId: undefined, edgeKind: undefined, sameClient: undefined, samePath: undefined }, identity: agent("claimed", "none") })], expect: ["ai_agent weak: claimed_only @unbound"] },
  { name: "a proven request says more than a name in the page event", events: [request(1, { ...(bot("verified", "ip_snapshot", "match") as object), tokenId: token1 }), page(1, { page: { automation: 4 }, net: {}, binding: { edgeKind: "automated" }, identity: agent("claimed", "none") })], expect: ["ai_training_crawler verified: address", "ai_training_crawler verified: address @headline"] },
  { name: "the same agent, first in a page event that says nothing about it", events: [request(1), page(1), page(1, { page: { seq: 1, interacted: true, automation: 4 }, net: {}, identity: agent("verified", "signature") })], expect: ["ai_agent verified: signature", "ai_agent verified: signature @headline"] },
  { name: "a false name in the page event of a program", events: [page(1, { page: { automation: 4 }, net: {}, identity: agent("mismatch", "ip_snapshot", { name: "GPTBot", class: "ai_training_crawler", verifiable: true }) })], expect: ["automation strong: declared_automation @headline"] },
  { name: "no page event, and nothing known about the site", events: [request(1)], expect: ["unknown weak: "] },
  { name: "no page event on a site where they arrive", events: [...busySite, request(1)], expect: ["browser_no_page_event weak: no_page_event"] },
  { name: "19 pages are too few to know whether page events arrive", events: [...visits(18, 18), request(1)], expect: ["unknown weak: "] },
  { name: "page events for 4 of 20 pages are enough", events: [...visits(19, 4), request(1)], expect: ["browser_no_page_event weak: no_page_event"] },
  { name: "page events for 3 of 20 pages are not", events: [...visits(19, 3), request(1)], expect: ["unknown weak: "] },
  {
    name: "only a page with a token can lack a page event",
    events: [
      ...busySite,
      request(1, { request: { outcome: "redirect", status: 302 }, tokenId: null }),
      request(2, { request: { outcome: "error", status: 404 } }),
      request(3, { request: { outcome: "speculative", purpose: "prefetch" } }),
      request(4, { request: { surface: "pdf", contentType: "application/pdf" }, tokenId: null }),
      request(5, { request: { surface: "markdown", contentType: "text/markdown" }, tokenId: null }),
      request(6, { tokenId: null }),
    ],
    expect: Array(6).fill("unknown weak: "),
  },
  { name: "the same ids on two sites", events: [request(1), page(1, { page: { interacted: true } }), page(1, { page: { automation: 1 }, site: "blog.example" })], expect: ["browser_interactive strong: input", "browser_interactive strong: input @headline", "automation strong: declared_automation @headline"] },
  {
    name: "each visitor may use a token so many times, and an unknown one is never suspected",
    options: { maxPagesPerVisitor: 2 },
    events: [
      ...[1, 2, 3, 4].map((n) => page(n, { binding: { tokenId: token1 } }, n)),
      page(5, { binding: { tokenId: token1, sameClient: false }, net: { visitorKey: "k_visitor0002" } }, 5),
      ...[6, 7, 8].map((n) => page(n, { binding: { tokenId: token1, sameClient: undefined }, net: { visitorKey: undefined } }, n)),
    ],
    expect: [
      ...Array(2).fill("browser_no_input moderate: no_input shared_token @headline"),
      ...Array(2).fill("browser_no_input moderate: no_input shared_token too_many_pages @suspect"),
      "browser_no_input moderate: no_input client_changed shared_token @headline",
      ...Array(3).fill("browser_no_input moderate: no_input client_unchecked shared_token @headline"),
    ],
  },
];

const isBusy = (u: LabelUpdate) => /9\d{3}$/.test(u.kind === "page" ? u.event.page.instance : u.id);
const show = (u: LabelUpdate) => `${u.label.label} ${u.label.confidence}: ${u.label.reasons.join(" ")}${u.kind === "page" ? ` @${u.label.series}` : ""}${u.referral ? ` < ${u.referral.source}${u.referral.paid ? " paid" : ""}` : ""}`;

describe("the rules", () => {
  it.each(CASES)("$name", ({ options, events, expect: wanted }) => {
    for (const e of events) expect(problems(e)).toEqual([]);
    expect(labelEvents(events, options).filter((u) => !isBusy(u)).map(show)).toEqual(wanted);
    // The order of arrival never matters.
    expect(labelEvents([...events].reverse(), options).filter((u) => !isBusy(u)).map(show).sort()).toEqual([...wanted].sort());
  });

  it("schema/label-cases.json has the same cases", async () => {
    const cases = CASES.map(({ name, options, events }) => ({
      name,
      options,
      events,
      expect: labelEvents(events, options).map((u) => ({ kind: u.kind, site: u.event.site, id: u.kind === "page" ? u.event.page.instance : u.id, ...u.label, ...(u.referral ? { referral: u.referral } : {}) })),
    }));
    const lines = cases.map((c) => `  { "name": ${JSON.stringify(c.name)},${c.options ? ` "options": ${JSON.stringify(c.options)},` : ""}\n    "events": [\n      ${c.events.map((e) => JSON.stringify(e)).join(",\n      ")}],\n    "expect": [\n      ${c.expect.map((e) => JSON.stringify(e)).join(",\n      ")}] }`);
    await expect(`[\n${lines.join(",\n")}\n]\n`).toMatchFileSnapshot("../schema/label-cases.json");
  });

  it("your own check of the address counts", () => {
    const claimed = request(1, bot("claimed", "ip_snapshot", "no_coverage"));
    expect(labelRequest(claimed, { recheck: "match" })).toMatchObject({ label: "ai_training_crawler", confidence: "verified" });
    expect(labelRequest(claimed, { recheck: "miss" })).toMatchObject({ label: "automation", reasons: ["spoofed_identity"] });
    // An address that has left the list since then is no reason for an accusation.
    expect(labelRequest(request(1, bot("verified", "ip_snapshot", "match")), { recheck: "miss" })).toMatchObject({ label: "ai_training_crawler", confidence: "weak" });
    expect(labelRequest(request(1, bot("verified", "signature", "match")), { recheck: "miss" }).confidence).toBe("verified");
    const old = bot("verified", "ip_snapshot", "match", { edgeCheck: { method: "ip_snapshot", result: "match", snapshotAgeSec: 200 * DAY } });
    expect(labelRequest(request(1, old), { recheck: "match" }).confidence).toBe("verified");
  });
});

describe("snapshots of one page", () => {
  it("keep the largest of each measure, in any order", () => {
    const a = page(1, { page: { seq: 0, visibleMs: 3000, scrollPct: 75 } });
    const b = page(1, { page: { seq: 2, visibleMs: 1000, interacted: true }, binding: { status: "absent" } }, 5);
    for (const merged of [mergePages(a, b), mergePages(b, a), mergePages(mergePages(a, b), a)]) {
      expect(merged).toMatchObject({ ts: at(1), page: { seq: 2, visibleMs: 3000, scrollPct: 75, interacted: true }, binding: { status: "ok" } });
    }
  });
});

describe("one token, many pages", () => {
  const labels = (events: TelemetryEvent[]) => {
    const count: Partial<Record<string, number>> = {};
    for (const u of labelEvents(events)) if (u.kind === "page") count[`${u.label.label}@${u.label.series}`] = (count[`${u.label.label}@${u.label.series}`] ?? 0) + 1;
    return count;
  };
  const many = (n: number, over: (i: number) => Parameters<typeof page>[1]) =>
    Array.from({ length: n }, (_, i) => page(i, { ...over(i), binding: { tokenId: "token00000000001", ...over(i)?.binding } }));

  it("300 people who read one cached page twice are 600 views", () => {
    const events = [request(1), ...many(600, (i) => ({ net: { visitorKey: `k_${i % 300}` }, binding: { sameClient: false } }))];
    expect(labels(events)).toEqual({ "browser_no_input@headline": 600 });
  });
  it("300 people in a cached single-page app with 3 routes are 900 views", () => {
    expect(labels(many(900, (i) => ({ net: { visitorKey: `k_${i % 300}` }, page: { nav: i < 300 ? "load" : "spa", path: `/${Math.floor(i / 300)}` }, binding: { samePath: i < 300, sameClient: false } })))).toEqual({ "browser_no_input@headline": 900 });
  });
  it("without addresses, 5000 views of one page are all counted", () => {
    expect(labels(many(5000, () => ({ net: { visitorKey: undefined }, binding: { sameClient: undefined } })))).toEqual({ "browser_no_input@headline": 5000 });
  });
  it("one visitor counts 1000 times and no more, and the same ones in any order", () => {
    const events = many(1300, (i) => ({ page: { path: `/p${i}` }, binding: { samePath: false } })).map((e, i) => ({ ...e, ts: at(i / 100) }));
    expect(labels(events)).toEqual({ "browser_no_input@headline": 1000, "browser_no_input@suspect": 300 });
    const suspects = (list: TelemetryEvent[]) => labelEvents(list).flatMap((u) => (u.kind === "page" && u.label.series === "suspect" ? u.id : [])).sort();
    expect(suspects([...events].reverse())).toEqual(suspects(events));
    expect(suspects(events)[0]).toBe("shop.example instance1000");
  });
  it("a long visit to a single-page app is counted whole", () => {
    for (const sameClient of [true, false, undefined]) expect(labels(many(120, (i) => ({ page: { nav: i ? "spa" : "load" }, binding: { samePath: i === 0, sameClient } })))).toEqual({ "browser_no_input@headline": 120 });
  });
  it("a page event costs the same, however many came before", () => {
    const time = (n: number) => {
      const events = [request(1), ...many(n, (i) => ({ net: { visitorKey: `k_${i}` }, binding: { sameClient: i % 2 === 0 } }))];
      const labeler = createLabeler();
      const start = performance.now();
      for (const e of events) labeler.add([e], T0 + MIN);
      return (performance.now() - start) / n;
    };
    time(2000);
    expect(time(40_000)).toBeLessThan(time(2000) * 8 + 0.05);
  });
});

describe("while events arrive", () => {
  const brief = (updates: LabelUpdate[]) => updates.map((u) => `${u.kind} ${u.state} ${u.label.label}`);

  it("an agent that becomes known after the first snapshot revises the labels, and so does a source", () => {
    const labeler = createLabeler();
    const brief = (updates: LabelUpdate[]) => updates.map((u) => `${u.kind} ${u.state} ${show(u)}`).sort();
    expect(brief(labeler.add([request(1, { referral: fromChatGpt }), page(1)], T0))).toEqual(["page final browser_no_input moderate: no_input @headline < chatgpt", "request final browser_no_input moderate: no_input < chatgpt"]);
    expect(brief(labeler.add([page(1, { page: { seq: 1, automation: 4 }, net: {}, identity: agent("verified", "signature") })], T0))).toEqual(["page revised ai_agent verified: signature @headline", "request revised ai_agent verified: signature"]);
  });

  it("a request waits for its page event, and later facts revise the label", () => {
    const labeler = createLabeler();
    expect(labeler.add([request(1)], T0)).toEqual([]);
    expect(brief(labeler.current())).toEqual(["request provisional unknown"]);
    expect(brief(labeler.add([page(1)], T0 + MIN)).sort()).toEqual(["page final browser_no_input", "request final browser_no_input"]);
    expect(labeler.add([page(1)], T0 + MIN)).toEqual([]); // A retry changes nothing.
    expect(brief(labeler.add([page(1, { page: { seq: 1, interacted: true } })], T0 + 2 * MIN)).sort()).toEqual(["page revised browser_interactive", "request revised browser_interactive"]);
  });

  it("without a page event it is decided after 30 minutes, and still revised afterwards", () => {
    const labeler = createLabeler();
    labeler.add([...busySite, request(1)], T0 + 2 * MIN);
    expect(labeler.sweep(T0 + 29 * MIN)).toEqual([]);
    expect(brief(labeler.sweep(T0 + 31 * MIN))).toEqual(["request final browser_no_page_event"]);
    expect(labeler.sweep(T0 + 32 * MIN)).toEqual([]);
    expect(brief(labeler.add([page(1)], T0 + 40 * MIN)).sort()).toEqual(["page final browser_no_input", "request revised browser_no_input"]);
  });

  it("labels from before the site had 20 visits are corrected, and a quiet night undoes nothing", () => {
    const labeler = createLabeler();
    labeler.add([request(1), request(2, { client: { kind: "unknown" } })], T0);
    expect(brief(labeler.sweep(T0 + 31 * MIN))).toEqual(["request final unknown", "request final unknown"]);
    labeler.add(busySite, T0 + 32 * MIN);
    expect(brief(labeler.sweep(T0 + 62 * MIN))).toEqual(["request revised browser_no_page_event"]);
    labeler.add([request(3, {}, 30 * 60)], T0 + 30 * 60 * MIN);
    expect(brief(labeler.sweep(T0 + 31 * 60 * MIN))).toEqual(["request final browser_no_page_event"]);
  });

  it("after a long pause, waiting requests still get their label", () => {
    const labeler = createLabeler();
    labeler.add([request(1)], T0);
    expect(brief(labeler.sweep(T0 + 72 * 60 * MIN))).toEqual(["request final unknown"]);
    expect(labeler.stats.requests).toBe(0);
  });

  it("bots are final at once", () => {
    expect(brief(createLabeler().add([request(1, http), request(2, bot("verified", "ip_snapshot", "match"))], T0))).toEqual(["request final automation", "request final ai_training_crawler"]);
  });

  it("the request can come after its page event", () => {
    const labeler = createLabeler();
    labeler.add([page(1, { binding: { edgeKind: "automated" } })], T0);
    expect(brief(labeler.add([request(1, { ...(bot("verified", "ip_snapshot", "match") as object), tokenId: "token00000000001" })], T0)).sort()).toEqual(["page revised ai_training_crawler", "request final ai_training_crawler"]);
  });

  it("forgets after 48 hours, counts what comes later, and ignores junk", () => {
    const labeler = createLabeler();
    labeler.add([request(1), page(1)], T0);
    labeler.sweep(T0 + 49 * 60 * MIN);
    expect(labeler.stats).toEqual({ requests: 0, pages: 0, late: 0, ignored: 0 });
    labeler.add([request(2), null, {}, "x", { v: 2, ts: at(0) }] as never, T0 + 49 * 60 * MIN);
    expect(labeler.stats).toEqual({ requests: 0, pages: 0, late: 1, ignored: 4 });
  });

  it("an incomplete event does not cost the others of its batch", () => {
    const labeler = createLabeler();
    const broken = [request(1), page(1)].flatMap((e) => Object.keys(e).filter((k) => !["env", "sdk", "tokenId", "signature", "referral", "platform", "hint"].includes(k)).map((k) => ({ ...e, [k]: undefined })));
    expect(labeler.add([...broken, request(2, http)] as never, T0)).toHaveLength(1);
    expect(labeler.stats).toEqual({ requests: 1, pages: 0, late: 0, ignored: broken.length });
  });

  it("memory has a limit, and nothing is let go without a label", () => {
    const labeler = createLabeler({ maxTracked: 100 });
    const updates = labeler.add(Array.from({ length: 1000 }, (_, i) => request(i)), T0);
    expect(updates.length + labeler.stats.requests).toBe(1000);
    expect(labeler.stats.requests).toBeLessThanOrEqual(100);
  });

  it("a flood of bots does not decide about visitors who are still reading", () => {
    const labeler = createLabeler({ maxTracked: 100 });
    labeler.add([request(1), request(2)], T0);
    for (let i = 0; i < 50; i++) labeler.add(Array.from({ length: 50 }, (_, n) => request(1000 + i * 50 + n, http)), T0);
    expect(brief(labeler.add([page(1, { page: { interacted: true } })], T0 + MIN)).sort()).toEqual(["page final browser_interactive", "request final browser_interactive"]);
  });

  it("an error in your own address check is no answer", () => {
    const labeler = createLabeler({ recheck: () => { throw new Error("database away"); } });
    expect(labeler.add([request(1, bot("claimed", "ip_snapshot", "no_coverage"))], T0)[0]!.label).toMatchObject({ label: "ai_training_crawler", confidence: "weak" });
  });

  it("never passes a client address on", () => {
    const event = request(1, { ...(bot("claimed", "ip_snapshot", "no_coverage") as object), net: { ip: "203.0.113.9" } });
    const seen: Array<string | undefined> = [];
    const updates = createLabeler({ recheck: (e: RequestEvent) => (seen.push(e.net.ip), "match") }).add([event], T0);
    expect(seen).toEqual(["203.0.113.9"]);
    expect(updates[0]!.label.confidence).toBe("verified");
    expect(JSON.stringify(updates)).not.toContain("203.0.113.9");
    expect(event.net.ip).toBe("203.0.113.9");
  });

  it("labels 100,000 events in a few seconds", () => {
    const events = Array.from({ length: 50_000 }, (_, i) => [request(i), page(i, { page: { interacted: i % 2 === 0 } })]).flat();
    const start = performance.now();
    const count = new Map<FinalLabel, number>();
    for (const u of labelEvents(events)) count.set(u.label.label, (count.get(u.label.label) ?? 0) + 1);
    expect(Object.fromEntries(count)).toEqual({ browser_interactive: 50_000, browser_no_input: 50_000 });
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  it("converges on client_changed, handles keepMs=Infinity, isolates sites, and suppresses unchecked repeats", () => {
    // 1. client_changed emits on RequestEvent then revises when original client arrives.
    const l1 = createLabeler();
    expect(brief(l1.add([request(1), page(1, { binding: { sameClient: false } }, 1)], T0))).toEqual(["request final unknown", "page final browser_no_input"]);
    expect(brief(l1.add([page(2, { page: { interacted: true }, binding: { tokenId: token1, sameClient: true } }, 2)], T0 + 2 * MIN))).toContain("request revised browser_interactive");

    // 2. sweep(Infinity) and keepMs: Infinity do not throw or purge.
    const l2 = createLabeler({ keepMs: Infinity });
    l2.add([request(1), page(1)], T0);
    expect(l2.sweep(Infinity)).toEqual([]);
    expect(l2.stats).toMatchObject({ requests: 1, pages: 1 });

    // 3. Same eventId across two sites do not collide in createLabeler().
    const l3 = createLabeler();
    l3.add([request(1, { site: "a.example" }), request(1, { site: "b.example" })], T0);
    expect(l3.stats.requests).toBe(2);

    // 4. Reload with sameClient: undefined suppresses repeat referral.
    const r = labelEvents([
      request(1, { referral: fromChatGpt }),
      page(1, { page: { nav: "reload" }, binding: { sameClient: undefined } }),
    ]).find((u) => u.kind === "request");
    expect(r?.referral).toBeUndefined();

    // 5. trim() keeps active tokens/visitors consistent when bounded by maxTracked.
    const l4 = createLabeler({ maxTracked: 5, maxPagesPerVisitor: 2 });
    const added = Array.from({ length: 10 }, (_, i) => [request(i), page(i)]).flat();
    l4.add(added, T0);
    expect(l4.stats.requests).toBeLessThanOrEqual(5);
    expect(l4.stats.pages).toBeLessThanOrEqual(5);
  });
});

describe("the order of arrival", () => {
  const signed = (n: number, minutes: number) => request(n, { ...(bot("verified", "signature", "match") as object), tokenId: tokenId(n), signature: signature("n1") }, minutes);

  it("the earlier of two uses of a signature is the original, whichever arrives first", () => {
    for (const events of [[signed(1, 0), signed(2, 40)], [signed(2, 40), signed(1, 0)]]) {
      const labels = Object.fromEntries(labelEvents(events).map((u) => [u.id, u.label.confidence]));
      expect(labels).toEqual({ [id(1)]: "verified", [id(2)]: "weak" });
    }
  });

  it("while events arrive, the copy and its page are corrected", () => {
    const labeler = createLabeler();
    const own = page(2, { binding: { edgeKind: "automated" } }, 41);
    expect(labeler.add([signed(2, 40), own], T0 + 41 * MIN).map((u) => u.label.confidence)).toEqual(["verified", "verified"]);
    const after = labeler.add([signed(1, 0)], T0 + 42 * MIN);
    expect(Object.fromEntries(after.map((u) => [`${u.kind} ${u.event.eventId === id(1) ? "original" : "copy"}`, u.label.confidence]))).toEqual({ "request original": "verified", "request copy": "weak", "page copy": "weak" });
  });

  it("random sets get the same labels in any order, at once or one by one", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % n;
    const shuffle = <V,>(list: V[]) => list.map((v) => [random(1e6), v] as const).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    const brief = (updates: Iterable<LabelUpdate>) => [...updates].map((u) => `${u.kind} ${u.id} ${u.label.label} ${u.label.confidence} ${u.kind === "page" ? u.label.series : ""} ${[...u.label.reasons].sort().join()} ${u.label.agent?.name} ${u.referral?.source}`).sort();
    for (let round = 0; round < 500; round++) {
      const visits = 1 + random(3);
      const referral = () => [undefined, fromChatGpt, { source: "claude", via: "utm" } as const][random(3)];
      const events: TelemetryEvent[] = Array.from({ length: visits }, (_, i) => request(i, { client: { kind: (["browser", "unknown", "http_client"] as const)[random(3)] }, referral: referral() ?? null }, i));
      for (let p = random(8); p > 0; p--) {
        const binding = { tokenId: tokenId(random(visits)), samePath: random(3) > 0, sameClient: [true, false, undefined][random(3)] };
        const [visitorKey, automation] = [`k_${random(4)}`, random(6) ? 0 : 1];
        const nav = (["load", "spa", "bfcache", "reload"] as const)[random(4)];
        const name = () => (random(4) ? undefined : agent((["verified", "claimed", "mismatch"] as const)[random(3)]!, "ip_snapshot", { name: `bot${random(2)}` }));
        for (let seq = random(4); seq >= 0; seq--) {
          // Some page ids come back with another token, address or status.
          const other = random(5) === 0 ? { ...binding, tokenId: tokenId(random(visits)), sameClient: random(2) > 0, status: (["ok", "absent", "bad"] as const)[random(3)] } : binding;
          events.push(page(100 + p, { page: { seq, nav, interacted: seq > 0, automation }, binding: other, net: { visitorKey: random(6) ? visitorKey : "k_9" }, referral: referral(), identity: name() }, 5 + p + seq));
        }
      }
      const options = { maxPagesPerVisitor: 1 + random(4) };
      const wanted = brief(labelEvents(events, options));
      expect(brief(labelEvents(shuffle(events), options))).toEqual(wanted);
      const labeler = createLabeler({ waitMs: 0, ...options });
      const last = new Map<string, LabelUpdate>();
      const keep = (updates: LabelUpdate[]) => updates.forEach((u) => last.set(u.kind + u.id, u));
      for (const e of shuffle(events)) keep(labeler.add([e], T0 + 60 * MIN));
      keep(labeler.sweep(T0 + 61 * MIN));
      expect(brief(last.values())).toEqual(wanted);
    }
  });
});

describe("saving labels", () => {
  const update = (n: number) => labelEvents([request(n, http)]);

  it("what could not be saved goes first the next time, and only the newest label of each", async () => {
    const saved: string[][] = [];
    let away = true;
    const store = createSaver(async (updates) => {
      if (away) throw new Error("disk full");
      saved.push(updates.map((u) => `${u.id} ${u.label.label}`));
    });
    await expect(store(update(1))).rejects.toThrow("disk full");
    await expect(store([{ ...update(1)[0]!, label: { label: "unknown", confidence: "weak", reasons: [] } } as LabelUpdate, ...update(2)])).rejects.toThrow();
    away = false;
    await store([]); // The sender's second try brings nothing new.
    expect(saved).toEqual([[`${id(1)} unknown`, `${id(2)} automation`]]);
    await store([]);
    expect(saved).toHaveLength(1);
  });

  it("saves one batch at a time", async () => {
    let running = 0;
    const store = createSaver(async () => {
      expect(++running).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      running--;
    });
    await Promise.all([1, 2, 3].map((n) => store(update(n))));
  });
});

describe("who a label is about", () => {
  /** The last page view of these events, or else their last request. */
  const who = (...events: TelemetryEvent[]) => {
    const labels = labelEvents(events);
    return describeVisitor(labels.filter((l) => l.kind === "page").at(-1) ?? labels.at(-1)!);
  };
  const used = { page: { interacted: true } };

  it("a browser, whether somebody used it, and which AI product sent it", () => {
    expect(who(request(1), page(1, used))).toEqual({ kind: "browser_with_input", confidence: "strong", summary: "Browser with input" });
    expect(who(request(1), page(1))).toEqual({ kind: "browser", confidence: "moderate", summary: "Browser, no input seen" });
    expect(who(request(1), page(1, { ...used, referral: fromChatGpt }))).toEqual({ kind: "browser_with_input", confidence: "strong", referral: fromChatGpt, summary: "Browser with input, from chatgpt" });
    expect(who(request(1), page(1, { ...used, referral: { source: "chatgpt", via: "marker", paid: true } })).summary).toBe("Browser with input, from an advertisement in chatgpt");
    expect(who(request(1), page(1, { page: { interacted: true, aiBrowser: "comet" } }))).toMatchObject({ kind: "browser_with_input", aiBrowser: "comet", summary: "Browser with input (calls itself comet)" });
    expect(describeVisitor(labelEvents([...busySite, request(1)]).find((l) => l.id === id(1))!)).toMatchObject({ kind: "browser", confidence: "weak" });
  });

  it("a crawler, a fetcher or an agent, with its vendor and what that rests on", () => {
    const named = (cls: string, status: "verified" | "claimed", over = {}) => request(1, bot(status, status === "verified" ? "ip_snapshot" : "none", status === "verified" ? "match" : "not_run", { class: cls, ...over }));
    expect(who(named("ai_training_crawler", "verified"))).toEqual({ kind: "ai_crawler", name: "GPTBot", vendor: "openai", confidence: "verified", summary: "AI crawler: GPTBot by openai, verified" });
    expect(who(named("ai_search_crawler", "claimed"))).toMatchObject({ kind: "ai_crawler", confidence: "weak", summary: "AI crawler: GPTBot by openai, claimed" });
    expect(who(named("ai_user_fetch", "verified"))).toMatchObject({ kind: "ai_fetcher", summary: "AI fetcher for a user: GPTBot by openai, verified" });
    expect(who(named("ai_agent", "verified"))).toMatchObject({ kind: "ai_agent", summary: "AI agent: GPTBot by openai, verified" });
    for (const cls of ["search_crawler", "unfurler", "monitor", "feed_reader", "other_bot"]) expect(who(named(cls, "claimed")).kind, cls).toBe("other_bot");
    expect(who(named("other_bot", "claimed", { name: "SomeBot", operator: undefined }))).toEqual({ kind: "other_bot", name: "SomeBot", confidence: "weak", summary: "Other bot: SomeBot, claimed" });
    // An old list still speaks for them, and "verified" would say too much.
    expect(who(named("ai_agent", "verified", { edgeCheck: { method: "ip_snapshot", result: "match", snapshotAgeSec: 91 * DAY } })).summary).toBe("AI agent: GPTBot by openai, strong");
  });

  it("a program without a name, and nobody we can tell", () => {
    expect(who(request(1), page(1, { page: { automation: 1, interacted: true } }))).toEqual({ kind: "automation", confidence: "strong", summary: "Automated browser or program, vendor unknown" });
    expect(who(request(1, http))).toMatchObject({ kind: "automation" });
    expect(who(request(1, { ...(http as object), request: { surface: "mcp", method: "POST", outcome: "resource" } }))).toMatchObject({ kind: "mcp_client", summary: "MCP client" });
    expect(who(request(1, { client: { kind: "unknown", evidence: [], browser: undefined }, tokenId: null }))).toEqual({ kind: "unknown", confidence: "weak", summary: "Unknown" });
  });

  it("never says that somebody is human, and answers for every case above", () => {
    for (const { events } of CASES) {
      for (const update of labelEvents(events)) {
        const visitor = describeVisitor(update);
        expect(visitor.summary).toMatch(/^(?:Browser|AI |Other bot|Automated browser|MCP client|Unknown)/);
        expect(JSON.stringify(visitor)).not.toMatch(/human|person|people|real user/i);
        expect(visitor.confidence).toBe(update.label.confidence);
      }
    }
  });
});
