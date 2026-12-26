#!/usr/bin/env node
/**
 * Breaks the security code on purpose, one place at a time, in a copy of the repository, and checks that
 * the tests notice. A mutation that survives means that a real mistake there would go unnoticed.
 *
 *   node scripts/mutate.mjs             all of them
 *   node scripts/mutate.mjs signature   those whose name contains the word
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const S = "test/web-bot-auth.test.ts";
const T = "test/page.test.ts";
/** Only what other implementations get, too. If it misses one of these, a wrong backend would pass as well. */
const L = "test/label-cases.test.ts";

/** [name, file, text that occurs once, replacement, tests that should fail] */
const MUTATIONS = [
  // ── Signatures ──
  ["signature: the cryptographic check always passes", "src/rfc9421.ts", 'if (await crypto.subtle.verify({ name: "Ed25519" }, key, sig as BufferSource, data)) return k;', "await crypto.subtle.verify({ name: \"Ed25519\" }, key, sig as BufferSource, data); return k;", S],
  ["signature: any host of the request is accepted", "src/rfc9421.ts", '  if (!host) return done("unverified", "authority-not-ours");', "  if (!host) return done(\"verified\");", S],
  ["signature: the host is taken from the request, not from publicHosts", "src/rfc9421.ts", "return hosts.find((h) => h.host === requested || h.host === bare) ?? null;", 'return hosts.find((h) => h.host === requested || h.host === bare) ?? { scheme: "https", host: requested };', S],
  ["signature: publicHosts is not required", "src/rfc9421.ts", 'if (hosts.length === 0) return done("unverified", "public-hosts-not-configured");', 'if (hosts.length === 0) hosts.push({ scheme: "https", host: url.host });', S],
  ["signature: the host need not be covered", "src/rfc9421.ts", 'if (!names.includes("@authority") && !names.includes("@target-uri"))', "if (false)", S],
  ["signature: the agent need not be covered", "src/rfc9421.ts", 'if (agentComps.length === 0) return done("invalid", "signature-agent-not-covered");', "", S],
  ["signature: expiry is ignored", "src/rfc9421.ts", "if (p.expires < nowSec - EXPIRY_GRACE_SEC)", "if (false)", "test/adversarial.test.ts"],
  ["signature: a start in the future is ignored", "src/rfc9421.ts", "if (p.created > nowSec + MAX_CLOCK_SKEW_SEC)", "if (false)", S],
  ["signature: any validity window", "src/rfc9421.ts", "p.expires <= p.created || p.expires - p.created > MAX_VALIDITY_WINDOW_SEC", "false", "test/adversarial.test.ts"],
  ["signature: another algorithm is accepted", "src/rfc9421.ts", 'if (p.alg !== undefined && p.alg !== "ed25519")', "if (false)", S],
  ["signature: the tag is ignored", "src/rfc9421.ts", "parsed.filter((p) => p.tag === TAG)", "parsed", S],
  ["signature: any signer is accepted", "src/rfc9421.ts", 'if (!signer) return done("unverified", "signer-not-allowlisted");', 'if (!signer) return done("verified");', S],
  ["signature: size is not limited", "src/rfc9421.ts", 'if (size > MAX_SIGNATURE_HEADER_BYTES) return fail("invalid", "headers-too-large");', "", S],
  ["signature: an error in the verifier escapes", "src/rfc9421.ts", 'return { present: true, evidence: { outcome: "invalid", reason: "verifier-error" } };', "throw err;", S],
  ["signature: one for another purpose is called a fake", "src/rfc9421.ts", "if (!agent && !input?.includes(TAG))", "if (!agent && !input && !signature)", S],
  ["signature: a stranger's signature is held against a known signer", "src/rfc9421.ts", "covered.find((a) => a.key === p.label) ?? ", "", S],
  ["signature: a signer that is named but not covered gets the credit", "src/rfc9421.ts", "covered.find((a) => findSigner(a.url, opts.signers))", "agents.find((a) => findSigner(a.url, opts.signers))", S],
  ["keys: a key that has run out is used", "src/keys.ts", " && nowSec <= (k.expSec ?? Infinity) + EXPIRY_GRACE_SEC", "", S],
  ["keys: a key is used before its time", "src/keys.ts", "nowSec >= (k.nbfSec ?? 0) - CLOCK_SKEW_SEC && ", "", S],
  ["keys: an old copy counts as new", "src/keys.ts", " - Number(age?.[1] ?? 0)", "", S],
  ["keys: any key of the signer matches any key id", "src/keys.ts", '(k.thumbprint === keyid || (signer.kidMode === "label" && k.kid === keyid))', "true", S],
  ["keys: a label counts where a thumbprint is required", "src/keys.ts", '(signer.kidMode === "label" && k.kid === keyid)', "k.kid === keyid", S],
  ["keys: a failed refresh removes the old keys", "src/keys.ts", "      e.failures++;\n", "      e.failures++;\n      e.keys = null;\n", S],
  ["keys: invented key ids cause a fetch each", "src/keys.ts", "if (e.keys && nowMs - e.lastAttemptMs < UNKNOWN_KEY_REFRESH_MS) return null;", "", S],
  ["keys: no pause after a failure", "src/keys.ts", "if (nowMs < e.retryAtMs) return null;", "", S],
  ["keys: any status counts as an answer", "src/keys.ts", 'if (res.status !== 200) {\n        await res.body?.cancel().catch(() => {});\n        throw new Error(`status ${res.status}`);\n      }', "", S],
  ["keys: the published test key is trusted", "src/keys.ts", "if (PUBLISHED_TEST_KEYS.has(jwk.x) || hasSmallOrder(jwk.x)) continue;", "if (hasSmallOrder(jwk.x)) continue;", S],
  ["keys: a key of small order is trusted", "src/keys.ts", "if (PUBLISHED_TEST_KEYS.has(jwk.x) || hasSmallOrder(jwk.x)) continue;", "if (PUBLISHED_TEST_KEYS.has(jwk.x)) continue;", S],
  ["keys: an empty list is taken for an error", "src/keys.ts", "if (!Array.isArray(body?.keys))", "if (!Array.isArray(body?.keys) || body.keys.length === 0)", S],
  ["keys: a withdrawn key works once more", "src/rfc9421.ts", 'if (found.state !== "found" || found.keyset === "stale") {', 'if (found.state !== "found") {', S],
  ["signature: an expired one hides who sent it", "src/rfc9421.ts", "  evidence.signer = clip((agent ?? agents[0]!).url, 200);\n", "", S],
  ["signature: one that cannot be checked is called a fake", "src/rfc9421.ts", 'return done("unverified", "algorithm-mismatch");', 'return done("invalid", "algorithm-mismatch");', S],
  ["keys: keys are used for ever", "src/keys.ts", "if (!e.keys || nowMs > e.freshUntilMs + MAX_STALE_MS)", "if (!e.keys)", S],

  // ── Tokens and page events ──
  ["token: a broken seal is accepted", "src/token.ts", 'if (!opened) return { status: "bad" };', 'if (!opened) return { status: "ok", edgeKind: "browser" };', T],
  ["token: works on every host", "src/token.ts", "return utf8.encode(host.trim().toLowerCase());", 'return utf8.encode("");', T],
  ["token: never expires", "src/token.ts", "const expired = ageSec > MAX_AGE_SEC;", "const expired = false;", T],
  ["token: an old copy of a page recognises its reader", "src/token.ts", "...(expired ? { ageSec: ageSec - (ageSec % DAY_SEC) } : { tokenId: bytesToBase64Url(iv), ageSec }),", "tokenId: bytesToBase64Url(iv), ageSec,", T],
  ["token: a new secret cuts off everybody on the site", "src/observer.ts", "[opts.siteSecret, ...(opts.previousSiteSecrets ?? [])]", "[opts.siteSecret]", T],
  ["token: another path is not reported", "src/token.ts", "samePath: plain.getUint32(1) === pathHash(seed, subject)", "samePath: true", T],
  ["token: another client is not reported", "src/token.ts", "sameClient: plain.getUint32(5) === clientHash(seed, subject)", "sameClient: true", T],
  ["page: a program that posts is not recognised", "src/observer.ts", "if (identity || namesProgram(request.headers)) page.automation |= 4;", "", T],
  ["token: an unknown address counts as the same client", "src/observer.ts", "if (!ip || !isPublicIp(ip) || platform.clientIpUnproven) return false;", "if (!ip) return true;", T],
  ["token: the address of a proxy counts as the same client", "src/observer.ts", 'return !forwarded || forwarded.split(",")', 'return true || forwarded!.split(",")', T],
  ["token: an application's own headers object is changed", "src/adapters/node.ts", 'return { ...arg, [own ?? "server-timing"]:', 'void (arg as Record<string, unknown>).x; return { ...Object.assign(arg, { "server-timing": value }), [own ?? "server-timing"]:', "test/node.test.ts"],
  ["page: a path may hold control characters", "src/page.ts", "/^\\/[!-~]*$/", "/^\\//", T],
  ["token: automation at the edge is forgotten", "src/token.ts", 'flags & FLAG.automated ? "automated"', 'false ? "automated"', T],
  ["token: a short secret is accepted", "src/options.ts", "if (siteSecret && !isStrongSecret(siteSecret))", "if (false)", T],
  ["page: posts from other sites are recorded", "src/page.ts", "return isOwnHost(new URL(origin).host, host, publicHosts);", "return true;", T],
  ["page: invented measures are recorded", "src/page.ts", "if (!VISIBLE_STEPS.includes(o.vis as number) || !SCROLL_STEPS.includes(o.sd as number)) return null;", "", T],

  // ── Identity ──
  ["identity: an address the client chose is believed", "src/identity.ts", 'if (platform.clientIpUnproven) return notRun("client_ip_unproven:weak");', "", "test/trust.test.ts"],
  ["identity: a private address accuses a crawler", "src/identity.ts", 'if (!isPublicIp(platform.clientIp)) return notRun("client_ip_not_public:weak");', "", "test/registry.test.ts"],
  ["identity: a partial list accuses", "src/identity.ts", 'if (feed?.completeness !== "stated")', "if (!feed)", "test/registry.test.ts"],
  ["identity: an old list accuses", "src/identity.ts", "if (snapshotAgeSec !== undefined && snapshotAgeSec > (feed.mismatchMaxAgeHours ?? 0) * 3600)", "if (false)", "test/registry.test.ts"],
  ["identity: a missing IPv6 list accuses", "src/identity.ts", 'return checked("claimed", "no_coverage", "ip_range_no_v6_coverage:weak");', 'return checked("mismatch", "miss", "ip_range_mismatch:hard");', "test/registry.test.ts"],
  ["identity: every channel may verify", "src/edge.ts", "(STRONG.has(verdict.channel) || verdict.vouched === true)", "true", "test/registry.test.ts"],
  ["identity: Vercel's bot headers are believed everywhere", "src/edge.ts", "if (!trustBotHeaders) return base;", "", "test/trust.test.ts"],
  ["identity: Vercel is assumed without proof", "src/platform.ts", 'process.env?.VERCEL === "1"', "true", "test/trust.test.ts"],
  ["host: a framework's localhost is taken for the site", "src/adapters/shared.ts", "return host && isHost(host) ?", "return false ?", "test/web.test.ts"],
  ["host: anything that looks like a host is used", "src/request.ts", "return new URL(`http://${text}/`).host !== \"\";", "return true;", "test/web.test.ts"],
  ["proxy: the first forwarded address is believed", "src/platform.ts", "return { clientIp: hops[hops.length - trustProxy] };", "return { clientIp: hops[0] };", "test/node.test.ts"],

  // ── Verdicts from a CDN ──
  ["edge: a wrong signature is accepted", "src/adapters/node.ts", 'return timingSafeEqual(createHmac("sha256", secret).update(message).digest(), Buffer.from(signature, "hex"));', "return true;", "test/edge.test.ts"],
  ["edge: a wrong signature is accepted outside Node", "src/edge-trust.ts", 'if (await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(m)))', "if (true)", "test/edge.test.ts"],
  ["edge: an old signature is accepted", "src/edge-trust.ts", "if (Math.abs(nowMs / 1000 - Number(seconds)) > MAX_AGE_SEC)", "if (false)", "test/edge.test.ts"],
  ["edge: the path is not signed", "src/edge-trust.ts", "method.toUpperCase(), host.toLowerCase(), target, verdict]", 'method.toUpperCase(), host.toLowerCase(), "", verdict]', "test/edge.test.ts"],
  ["edge: a wrong shared secret is accepted", "src/edge-trust.ts", "if (!secrets.map((s) => sameText(got, s)).some(Boolean))", "if (false)", "test/edge.test.ts"],
  ["edge: any client certificate is accepted", "src/adapters/node.ts", "return fingerprint !== undefined && allowed.has(plain(fingerprint));", "return fingerprint !== undefined;", "test/edge.test.ts"],
  ["edge: Cloudflare's bot headers are always believed", "src/edge.ts", "...(botHeaders && {", "...(true && {", "test/edge.test.ts"],
  ["edge: a copy sent by the client stays", "src/edge-trust.ts", "  out.headers.delete(VERDICT_HEADER);\n", "", "test/edge.test.ts"],

  // ── People, safety, privacy, delivery ──
  ["people: the name of a phone makes a bot", "src/registry.ts", '.replace(DEVICE_RE, " ")', "", "test/headers.test.ts"],
  ["people: readers of a page at /mcp are MCP clients", "src/hygiene.ts", 'return req.method.toUpperCase() === "POST" || /text\\/event-stream/i.test(req.headers.get("accept") ?? "");', "return true;", "test/hygiene.test.ts"],
  ["people: missing Sec-Fetch headers mean automation", "src/classify.ts", "if (!anyFetchMetadata && KNOWN_LIBRARY_RE.test(ua))", "if (!anyFetchMetadata)", "test/headers.test.ts"],
  ["people: missing Client Hints mean automation", "src/classify.ts", 'evidence.push(get("sec-ch-ua") ? "chua_coherent:strong" : "chua_missing_on_chromium:weak");', 'if (!get("sec-ch-ua")) return is("automated_browser", "ua_headless_brand:hard");', "test/headers.test.ts"],
  ["safety: background errors are not caught", "src/detached.ts", "      (err: unknown) => reportInternalError(err),\n", "      (err: unknown) => { throw err; },\n", "test/trust.test.ts"],
  ["safety: a mistake in the settings reaches visitors", "src/detached.ts", "    return await work();\n  } catch (err) {\n    reportInternalError(err);", "    return await work();\n  } catch (err) {\n    throw err;", "test/adapters.test.ts"],
  ["safety: middleware installed twice counts twice", "src/adapters/shared.ts", "if (seen.has(request)) {", "if (false) {", "test/adapters.test.ts"],
  ["safety: a worker's own class loses its private fields", "src/adapters/cloudflare.ts", "Reflect.apply(member, original, args)", "Reflect.apply(member, copy, args)", "test/adapters.test.ts"],
  ["safety: nobody waits for events on Vercel", "src/adapters/shared.ts", "return context?.waitUntil ? (p) => context.waitUntil!(p) : undefined;", "return undefined;", "test/adapters.test.ts"],
  ["safety: Markdown may be far longer than its page", "src/markdown.ts", "if (!converted || converted.markdown.length > 2 * Math.max(html.length, 32_768))", "if (!converted)", "test/markdown.test.ts"],
  ["proxy: cf-connecting-ip is believed outside Cloudflare", "src/adapters/cloudflare.ts", ', clientIpUnproven: true }),', " }),", "test/adapters.test.ts"],
  ["lists: one broken vendor stops the update of all", "scripts/update-registry.mjs", "        return old ? [id, old] : null;", "        throw err;", "test/registry.test.ts"],
  ["lists: a list may contain private addresses", "src/feeds.ts", "if (inside) issues.push(", "if (false) issues.push(", "test/registry.test.ts"],
  ["privacy: paths are not redacted", "src/redact.ts", 'if (looksRandom(rest)) return ":token";', "", "test/privacy.test.ts"],
  ["privacy: a UUID inside a longer name stays", "src/redact.ts", 'segment.replace(UUID_RE, ":id")', "segment", "test/privacy.test.ts"],
  ["privacy: everybody's TLS fingerprint is sent", "src/classify.ts", "return ja4 !== undefined && isProgram ?", "return ja4 !== undefined ?", "test/privacy.test.ts"],
  ["privacy: the full User-Agent of a rare browser is sent", "src/classify.ts", "...(ua && isProgram ? {", "...(ua ? {", "test/privacy.test.ts"],
  ["privacy: a browser sending a bot User-Agent leaks its UA", "src/classify.ts", 'const isProgram = namesItself && (kind !== "browser" || identity?.status === "verified");', "const isProgram = namesItself;", "test/privacy.test.ts"],
  ["privacy: MCP method is truncated before redaction", "src/observer.ts", "method: redactText(first.method.slice(0, 1024)).slice(0, 64),", "method: first.method.slice(0, 64),", "test/privacy.test.ts"],
  ["signature: proof leaks unallowlisted signature-agent or invalid content-digest", "src/rfc9421.ts", "if (p.components.every((c) => isSafeProofComponent(c, headers, agents, opts.signers))) {", 'if (p.components.every((c) => typeof c.item.value === "string" && ["@authority", "@method", "@scheme", "signature-agent", "content-digest"].includes(c.item.value))) {', S],
  ["privacy: a broken escape hides an email", "src/redact.ts", "text = text.replace(/%([2-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));", "break;", "test/privacy.test.ts"],
  ["privacy: the address is sent for everybody", "src/classify.ts", "if (identity.verifiable && !platform.clientIpUnproven && isPublicIp(platform.clientIp)) net.ip = platform.clientIp;", "net.ip = platform.clientIp;", "test/privacy.test.ts"],
  ["privacy: NDJSON contains addresses", "src/sinks/ndjson.ts", "events.map((e) => JSON.stringify(withoutAddress(e)))", "events.map((e) => JSON.stringify(e))", "test/sinks.test.ts"],
  ["delivery: a 400 is sent again", "src/delivery.ts", "status === 408 || status === 429 || status >= 500", "status >= 400", "test/delivery.test.ts"],
  ["delivery: every answer is a success", "src/delivery.ts", "  if (!res.ok) {", "  if (false) {", "test/delivery.test.ts"],
  ["delivery: one connection per visit on a server of your own", "src/adapters/shared.ts", "if (!platform.longLived)", "if (true)", "test/web.test.ts"],
  ["labels: readers of a cached page are called what filled the cache", "src/labels.ts", "if (known && same === true && !disguised) return result(known);", "if (known && !disguised) return result(known);", L],
  ["labels: a proven crawler with webdriver is just automation", "src/labels.ts", "if (known && same === true && !disguised) return result(known);", "if (known && same === true && !disguised && !page.automation) return result(known);", L],
  ["labels: a request is called what another reader of the page is", "src/labels.ts", "const use = binding.sameClient === true ? tally.own :", "const use = true ? tally.own :", L],
  ["labels: a page id can be taken over with another token", "src/labels.ts", "const earlier = compare(boundAt, known.boundAt) < 0;", "const earlier = true;", L],
  ["labels: whichever signature arrives first is the original", "src/labels.ts", "(first.at < at || (first.at === at && first.eventId < event.eventId))", "true", "test/labels.test.ts"],
  ["labels: a forged token counts as a page view", "src/labels.ts", 'binding.status === "bad" || context.crowded', "context.crowded", L],
  ["labels: a page from an old cache is no page view", "src/labels.ts", 'const genuine = binding.status === "ok" || binding.status === "expired";', 'const genuine = binding.status === "ok";', L],
  ["labels: one visitor counts without limit", "src/labels.ts", "item.crowded = arrives && from >= maxPagesPerVisitor;", "item.crowded = false;", L],
  ["labels: unknown visitors are suspected together", "src/labels.ts", 'const visitor = net.visitorKey && (status', "const visitor = (status", L],
  ["labels: an error page spoils the visit after it", "src/labels.ts", 'binding.errorPage && page.nav !== "spa"', "binding.errorPage", L],
  ["labels: a PDF without a page event is held against its reader", "src/labels.ts", ' && request.outcome === "page" && request.surface === "html" && tokenId !== null;', ";", L],
  ["labels: a few visits decide whether page events arrive", "src/labels.ts", "if (asked < 20) continue;", "if (asked < 2) continue;", L],
  ["labels: an old address list proves as much as a new one", "src/labels.ts", "const isOld = byList && snapshotAgeSec > OLD_LIST_SEC;", "const isOld = false;", L],
  ["labels: a browser under a false name is a program for sure", "src/labels.ts", 'client.kind === "browser" ? label("unknown", "weak", "spoofed_identity") : label("automation"', 'label("automation"', L],
  ["labels: a replayed signature stays verified", "src/labels.ts", "!(bySignature && replayed) && ", "", L],
  ["labels: labels that could not be saved are lost", "src/labels.ts", "    await save(batch.map(([, update]) => update));\n", "    for (const [key] of batch) unsaved.delete(key);\n    await save(batch.map(([, update]) => update));\n", "test/labels.test.ts"],

  // ── Address lists that are renewed ──
  ["lists: every miss asks the vendor", "src/address-lists.ts", "if (nowMs - last < DAY_MS) return nowMs - last < 2 * FETCH_TIMEOUT_MS;", "", "test/address-lists.test.ts"],
  ["lists: a copy from today is fetched again", "src/address-lists.ts", " || (this.matcher.ageSec(feedId, nowMs) ?? 0) * 1000 <= maxAgeMs", "", "test/address-lists.test.ts"],
  ["lists: a redirect is followed", "src/address-lists.ts", 'redirect: "manual", ', "", "test/address-lists.test.ts"],
  ["lists: any status counts as an answer", "src/address-lists.ts", "if (res.status !== 200) {\n      await res.body?.cancel().catch(() => {});\n      return;\n    }", "", "test/address-lists.test.ts"],
  ["lists: a new copy is not reviewed", "src/address-lists.ts", ".length === 0) this.matcher.renew(", ".length >= 0) this.matcher.renew(", "test/address-lists.test.ts"],
  ["lists: the size is not limited", "src/address-lists.ts", "readCapped(res, MAX_LIST_BYTES)", "res.text()", "test/address-lists.test.ts"],
  ["lists: they are fetched although that is turned off", "src/observer.ts", "const mayRefresh = opts.refreshAddressLists !== false;", "const mayRefresh = true;", "test/address-lists.test.ts"],
  ["lists: the site's own ranges are replaced", "src/observer.ts", ' || check.snapshotAgeSec === undefined) return false;', ") return false;", "test/address-lists.test.ts"],
  ["lists: a private range is accepted", "src/feeds.ts", "if (inside) issues.push(`not a public range: ${inside.raw}`);", "", "test/address-lists.test.ts"],

  // ── Where a visit came from ──
  ["referral: the site itself counts as a source", "src/observer.ts", " && !page.automation && !isFromHere;", " && !page.automation;", T],
  ["referral: a program counts as a visitor", "src/observer.ts", " && !page.automation && !isFromHere;", " && !isFromHere;", T],
  ["referral: every reload counts", "src/observer.ts", '(page.nav === "load" || page.nav === "prerender") && !page.embedded', "!page.embedded", T],
  ["referral: a tag outweighs the referrer", "src/registry.ts", '  if (from !== "") return null;\n', "", T],
  ["referral: a paid link makes any site ChatGPT", "src/registry.ts", 'marker === "oppref" && source === "chatgpt"', 'marker === "oppref"', "test/registry.test.ts"],
  ["referral: the marker of Google counts on every site", "src/registry.ts", ' && (from === "" || GOOGLE_RE.test(from))', "", "test/registry.test.ts"],
  ["referral: labels of programs have one", "src/labels.ts", "...(referral && !isProgram(result) ? { referral } : {}), event };", "...(referral ? { referral } : {}), event };", L],
  ["referral: another visitor's request lends its source", "src/labels.ts", "event.binding.sameClient === true && !context.shared && isLanding(event.page)", "isLanding(event.page)", L],

  ["referral: the site's other names are not known", "src/page.ts", "return bare === stripWww(host) || parsePublicHosts(publicHosts).some((h) => stripWww(h.host) === bare);", "return false;", T],
  ["delivery: Retry-After above maxPauseMs skips circuit breaker", "src/delivery.ts", "if (++this.failuresInARow >= (this.opts.pauseAfter ?? Infinity)) this.pausedUntil = Math.max(this.pausedUntil, now() + FAILURE_PAUSE_MS);", "", "test/delivery.test.ts"],
  ["delivery: reused batcher stays permanently aborted after shutdown", "src/batcher.ts", "this.queue = [];\n    }\n    this.stop = new AbortController();", "this.queue = [];\n    }", "test/delivery.test.ts"],
  ["proxy: X-Forwarded-Host trusts leftmost client hop", "src/adapters/node.ts", "return hops.length >= trustProxy ? hops[hops.length - trustProxy] : undefined;", "return hops[0];", "test/node.test.ts"],
  ["markdown: unclosed script tag leaks raw content", "src/html.ts", "if (drop && RAW.has(t.name) && t.match === undefined) break;", "", "test/markdown.test.ts"],
  ["people: Chromium behind CORS proxy stripping Sec-Fetch-Dest is called http_client", "src/classify.ts", 'if (mode === "cors" && !dest && !site && !sendsNoDest)', 'if (mode === "cors" && !dest && !sendsNoDest)', "test/headers.test.ts"],
  ["labels: unverifiable self-named bot claim on interactive browser overrides browser_interactive", "src/labels.ts", 'const unverifiedClaimedBrowser = Boolean(\n    event.client.kind === "browser" &&', 'const unverifiedClaimedBrowser = false && Boolean(\n    event.client.kind === "browser" &&', L],

  // ── Who runs the page ──
  ["page: a bot that runs a page is not named", "src/observer.ts", "        ...(identity ? { identity } : {}),\n        binding,", "        binding,", T],
  ["page: a named bot gets a pseudonym like a visitor", "src/observer.ts", "opts.siteSecret && !identity) net.visitorKey", "opts.siteSecret) net.visitorKey", T],
  ["labels: a name without proof outweighs what is known", "src/labels.ts", 'if (sender && (sender.confidence !== "weak" || !(known && same === true))) return result(sender);', "if (sender) return result(sender);", L],
  ["labels: a bot that runs a cached page is a browser", "src/labels.ts", 'if (sender && (sender.confidence !== "weak" || !(known && same === true))) return result(sender);', "", L],
  ["platform: an unknown group counts as an agent", "src/registry.ts", '?? "other_bot";\n}', '?? "ai_agent";\n}', "test/trust.test.ts"],
  ["people: a mail address makes a bot", "src/registry.ts", '.replace(/@[\\w.-]+/g, " ")', "", "test/registry.test.ts"],
  ["people: a browser that prefers Markdown is a program", "src/classify.ts", ' && !get("referer") && !CALLS_ITSELF_BROWSER_RE.test(ua)', "", "test/headers.test.ts"],
];

const only = process.argv[2];
const list = MUTATIONS.filter(([name]) => !only || name.includes(only));
const base = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-mutate-"));
const queue = [...list];
const survivors = [];
const start = performance.now();
await Promise.all(
  Array.from({ length: Math.max(1, Math.min(4, os.availableParallelism() - 3)) }, async (_, i) => {
    const dir = path.join(base, String(i));
    fs.mkdirSync(dir);
    for (const entry of ["src", "test", "schema", "scripts", "dist", "package.json", "tsconfig.json", "vitest.config.ts"]) fs.cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
    for (let mutation; (mutation = queue.shift()); ) {
      const [name, file, from, to, test] = mutation;
      const target = path.join(dir, file);
      const original = fs.readFileSync(target, "utf8");
      if (original.split(from).length !== 2) {
        survivors.push(`${name}: the text to replace occurs ${original.split(from).length - 1} times in ${file}. Update scripts/mutate.mjs.`);
        continue;
      }
      fs.writeFileSync(target, original.replace(from, () => to));
      const { caught, why } = await new Promise((resolve) => {
        execFile(process.execPath, [path.join(root, "node_modules/vitest/vitest.mjs"), "run", test, "--bail=1", "--reporter=json"], { cwd: dir, encoding: "utf8", maxBuffer: 1e8, timeout: 120_000 }, (err, out) => {
          // A failing assertion counts. A file that no longer loads would prove nothing.
          let failed = 0;
          try {
            failed = JSON.parse(out.slice(out.indexOf("{"))).numFailedTests;
          } catch {
            // Reported as a survivor.
          }
          resolve({ caught: Boolean(err) && failed > 0, why: err && !failed ? "the tests did not run" : "all tests still pass" });
        });
      });
      fs.writeFileSync(target, original);
      if (!caught) survivors.push(`${name} (${test}): ${why}`);
    }
  }),
);
fs.rmSync(base, { recursive: true, force: true }); // Removes the links to node_modules, not what they point to.
console.log(`mutations: ${list.length - survivors.length} of ${list.length} noticed, ${Math.round((performance.now() - start) / 1000)} s`);
for (const s of survivors) console.log(`  ✗ ${s}`);
process.exitCode = survivors.length > 0 ? 1 : 0;
