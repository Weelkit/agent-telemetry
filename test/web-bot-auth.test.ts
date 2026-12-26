/** Regression tests for the Web Bot Auth verifier. */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentTelemetry as nodeTelemetry } from "../src/adapters/node";
import {
  buildSignatureBase,
  checkWebBotAuth,
  cloudflareVerdict,
  createObserver,
  DEFAULT_IP_SNAPSHOT,
  defaultKeyStore,
  explainRequest,
  findSigner,
  parseSignatureAgents,
  parseSignatureBytes,
  parseSfItem,
  parseSignatureInputs,
  SignerKeyStore,
  vercelVerdict,
} from "./helpers/internal";
import { resetWarnings } from "../src/detached";
import { ed25519Thumbprint } from "../src/keys";
import type { EdgeVerdict, TelemetryEvent, RequestEvent } from "../src/types";
import type { WebBotAuthOptions } from "../src/rfc9421";
import { directory, makeKey, sign, type SignOptions, type TestKey } from "./helpers/sign";
import { until } from "./helpers/victim";

const NOW = Math.floor(Date.parse(DEFAULT_IP_SNAPSHOT.generatedAt) / 1000) + 60;
const SHOP = "https://shop.example/pricing";
const chatgpt = findSigner("https://chatgpt.com")!;
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const DUCKDUCKBOT = "DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)"; // Its list is complete, so a miss counts.

let key: TestKey;
let store: SignerKeyStore;

beforeEach(async () => {
  resetWarnings();
  defaultKeyStore.clear();
  key = await makeKey();
  store = new SignerKeyStore();
  await store.prime(chatgpt, [key.jwk], 600_000, NOW * 1000);
});

const signed = (o: Partial<SignOptions> = {}) => sign({ key, url: SHOP, nowSec: NOW, ...o });
const check = async (headers: Headers, o: WebBotAuthOptions = {}, url = SHOP) =>
  (await checkWebBotAuth(url, headers, { nowMs: NOW * 1000, publicHosts: ["shop.example"], keyStore: store, ...o })).evidence;

describe("a signature counts only for the operator's own hosts", () => {
  it("rejects a signature made for another site even when the request claims that site's host", async () => {
    const fetchKeyDirectory = vi.fn();
    const stolen = await signed({ url: "https://attacker.example/pricing" });

    // Replayed with a forged Host: the URL the adapter sees is attacker.example.
    expect(await check(stolen, { fetchKeyDirectory }, "https://attacker.example/pricing")).toMatchObject({ outcome: "unverified", reason: "authority-not-ours" });
    // Replayed with the real Host: the signature does not match.
    expect(await check(stolen, { fetchKeyDirectory })).toMatchObject({ outcome: "invalid", reason: "signature-mismatch" });
    expect(fetchKeyDirectory).not.toHaveBeenCalled();
  });

  it("never verifies, and never fetches, without publicHosts", async () => {
    const fetchKeyDirectory = vi.fn();
    for (const publicHosts of [undefined, [], ["*"], ["  "]]) {
      expect(await check(await signed(), { publicHosts, fetchKeyDirectory, keyStore: new SignerKeyStore() })).toMatchObject({
        outcome: "unverified",
        reason: "public-hosts-not-configured",
      });
    }
    expect(fetchKeyDirectory).not.toHaveBeenCalled();
  });

  it("does not accept look-alike hosts, and does accept a configured port or a stripped default port", async () => {
    for (const host of ["shop.example.evil.example", "evil-shop.example", "shop.example:8443"]) {
      const url = `https://${host}/pricing`;
      expect(await check(await signed({ url }), {}, url), host).toMatchObject({ outcome: "unverified", reason: "authority-not-ours" });
    }
    const url = "https://shop.example:8443/pricing";
    expect(await check(await signed({ url }), { publicHosts: ["shop.example:8443"] }, url)).toMatchObject({ outcome: "verified" });
    // TLS ended at a proxy that forwards `Host: shop.example:443` over plain http.
    expect(await check(await signed(), {}, "http://shop.example:443/pricing")).toMatchObject({ outcome: "verified", authority: "shop.example" });
  });

  it("holds on a real Node server: forged Host and X-Forwarded-Host are not verified, the real host is", async () => {
    const events: TelemetryEvent[] = [];
    const fetchKeyDirectory = vi.fn(async () => directory([key.jwk]));
    const mw = nodeTelemetry({
      publicHosts: ["shop.example"],
      nowMs: () => NOW * 1000,
      fetchKeyDirectory,
      maxBatchSize: 1,
      sink: { async send(b) { events.push(...b); } },
    });
    const server = http.createServer((req, res) => mw(req, res, () => res.setHeader("content-type", "text/html").end("ok")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const get = (headers: Record<string, string>) =>
      new Promise<void>((resolve, reject) => {
        http.get({ port, host: "127.0.0.1", path: "/pricing", headers }, (res) => res.resume().on("end", resolve)).on("error", reject);
      });
    try {
      const stolen = Object.fromEntries(await signed({ url: "https://attacker.example/pricing" }));
      await get({ ...stolen, host: "attacker.example" });
      await get({ ...stolen, host: "shop.example", "x-forwarded-host": "attacker.example" });
      // Node has no waitUntil, and this is the first signed request, so the keys must load by themselves.
      await get({ ...Object.fromEntries(await signed()), host: "shop.example" });
      await until(() => events.length === 3);
      const sigs = events.map((e) => (e as RequestEvent).signature);
      expect(sigs.map((s) => s?.outcome).sort()).toEqual(["invalid", "unverified", "verified"]);
      expect(events.filter((e) => (e as RequestEvent).identity?.status === "verified")).toHaveLength(1);
      expect(fetchKeyDirectory).toHaveBeenCalledTimes(1);
    } finally {
      await mw.shutdown();
      server.close();
    }
  });

  it("tells the operator once when publicHosts is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const obs = createObserver({ nowMs: () => NOW * 1000, sink: { async send() {} } });
    for (let i = 0; i < 3; i++) {
      await obs.observe({ request: { method: "GET", url: SHOP, headers: await signed() }, status: 200, platform: { platform: "node" } });
    }
    expect(warn.mock.calls.filter(([m]) => String(m).includes("publicHosts"))).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("loading and keeping keys", () => {
  const empty = () => new SignerKeyStore();

  it("loads keys without waitUntil and verifies the very first request", async () => {
    const fetchKeyDirectory = vi.fn(async () => directory([key.jwk]));
    expect(await check(await signed(), { keyStore: empty(), fetchKeyDirectory, waitForKeys: true })).toMatchObject({ outcome: "verified" });
    expect(fetchKeyDirectory).toHaveBeenCalledWith("https://chatgpt.com/.well-known/http-message-signatures-directory");
  });

  it("does not wait unless told to, then verifies the next request", async () => {
    const s = empty();
    const fetchKeyDirectory = vi.fn(async () => directory([key.jwk]));
    const headers = await signed();
    expect(await check(headers, { keyStore: s, fetchKeyDirectory })).toMatchObject({ outcome: "unverified", reason: "directory-unavailable" });
    await new Promise((r) => setTimeout(r, 5));
    expect(await check(headers, { keyStore: s, fetchKeyDirectory })).toMatchObject({ outcome: "verified" });
  });

  it("uses redirect: manual and accepts only status 200", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => directory([key.jwk]));
    try {
      expect(await check(await signed(), { keyStore: empty(), waitForKeys: true })).toMatchObject({ outcome: "verified" });
      expect(spy.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
    } finally {
      spy.mockRestore();
    }
    for (const status of [301, 302, 404, 500]) {
      const fetchKeyDirectory = async () => directory([key.jwk], { location: "https://evil.example/keys" }, status);
      expect(await check(await signed(), { keyStore: empty(), fetchKeyDirectory, waitForKeys: true }), String(status)).toMatchObject({ outcome: "unverified" });
    }
  });

  it("never trusts the RFC's published test key, nor one that verifies without a private key", async () => {
    // The last ones are points of small order: some runtimes accept a signature of zeros for them.
    const points = ["JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs", "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"];
    for (const x of points) {
      const keyStore = empty();
      const fetchKeyDirectory = async () => directory([{ kty: "OKP", crv: "Ed25519", x }]);
      // The message names exactly this key. A key that was taken in would give `signature-mismatch`, or worse.
      const headers = await signed({ params: `created=${NOW - 5};expires=${NOW + 300};keyid="${await ed25519Thumbprint(x)}";tag="web-bot-auth"` });
      expect(await check(headers, { keyStore, fetchKeyDirectory, waitForKeys: true }), x).toMatchObject({ outcome: "unverified", reason: "key-not-found" });
    }
  });

  it("refuses wrong content types and oversized directories", async () => {
    const bad = [
      async () => directory([key.jwk], { "content-type": "text/html" }),
      async () => directory([{ ...key.jwk, pad: "x".repeat(70_000) }]),
      async () => new Response('{"error":"try later"}', { headers: { "content-type": "application/http-message-signatures-directory+json" } }),
      async () => { throw new Error("offline"); },
    ];
    for (const fetchKeyDirectory of bad) {
      expect(await check(await signed(), { keyStore: empty(), fetchKeyDirectory, waitForKeys: true })).toMatchObject({ reason: "directory-unavailable" });
    }
  });

  it("1,000 invented key ids cause at most one fetch a minute", async () => {
    const fetchKeyDirectory = vi.fn(async () => directory([key.jwk]));
    const waits: Promise<unknown>[] = [];
    const attack = async (atSec: number) => {
      for (let i = 0; i < 1000; i++) {
        const headers = new Headers({
          "signature-agent": '"https://chatgpt.com"',
          "signature-input": `s=("@authority" "signature-agent");created=${NOW};expires=${NOW + 900};keyid="zz${i}";tag="web-bot-auth"`,
          signature: `s=:${btoa("x".repeat(64))}:`,
        });
        await check(headers, { nowMs: atSec * 1000, fetchKeyDirectory, waitUntil: (p) => waits.push(p) });
      }
      await Promise.all(waits);
    };
    await attack(NOW + 1);
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(0); // the keys were loaded a second ago
    await attack(NOW + 61);
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("a failed refresh keeps the good keys, marks them stale, and backs off", async () => {
    const fetchKeyDirectory = vi.fn(async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
    const later = NOW + 700; // past the 10-minute lifetime
    const headers = await signed({ nowSec: later });
    const opts = { nowMs: later * 1000, fetchKeyDirectory, waitForKeys: true };
    expect(await check(headers, opts)).toMatchObject({ outcome: "verified", keyset: "stale" });
    await new Promise((r) => setTimeout(r, 5));
    expect(await check(headers, opts)).toMatchObject({ outcome: "verified", keyset: "stale" });
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(1);
    await check(headers, { ...opts, nowMs: (later + 60) * 1000 });
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(1); // honours Retry-After
    await check(headers, { ...opts, nowMs: (later + 121) * 1000 });
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(2);
  });

  it("a withdrawn key stops working with the first request after the keys went stale, also when none is left", async () => {
    const later = NOW + 700; // past the 10-minute lifetime
    for (const left of [[], [(await makeKey()).jwk]]) {
      const keyStore = new SignerKeyStore();
      await keyStore.prime(chatgpt, [key.jwk], 600_000, NOW * 1000);
      const opts = { keyStore, nowMs: later * 1000, fetchKeyDirectory: vi.fn(async () => directory(left)), waitForKeys: true };
      expect(await check(await signed({ nowSec: later }), opts), `${left.length} left`).toMatchObject({ outcome: "unverified", reason: "key-not-found" });
      expect(opts.fetchKeyDirectory).toHaveBeenCalledTimes(1);
    }
  });

  it("a successful refresh that drops a key does revoke it", async () => {
    const other = await makeKey();
    const fetchKeyDirectory = async () => directory([other.jwk]);
    const later = NOW + 700;
    const headers = await signed({ nowSec: later });
    const opts = { nowMs: later * 1000, fetchKeyDirectory };
    await check(headers, opts);
    await new Promise((r) => setTimeout(r, 5));
    expect(await check(headers, opts)).toMatchObject({ outcome: "unverified", reason: "key-not-found" });
  });
});

describe("a signer renews its keys", () => {
  const kernel = findSigner("https://www.kernel.sh")!;
  const fromKernel = (o: Partial<SignOptions> = {}) => signed({ agent: '"https://www.kernel.sh"', ...o });
  const kernelKeys = async (jwk: object, primedSec: number, ttlSec = 3600) => {
    const keyStore = new SignerKeyStore();
    await keyStore.prime(kernel, [jwk], ttlSec * 1000, primedSec * 1000);
    return keyStore;
  };

  it("asks again when its copy of the key has run out, and never calls the genuine signature a fake", async () => {
    const keyStore = await kernelKeys({ ...key.jwk, exp: NOW - 600 }, NOW - 1800);
    const fetchKeyDirectory = vi.fn(async () => directory([{ ...key.jwk, exp: NOW + 3600 }]));
    const headers = await fromKernel();
    // Not waiting for the answer: unproven for now, but no accusation.
    expect(await check(headers, { keyStore, fetchKeyDirectory })).toMatchObject({ outcome: "unverified", reason: "key-not-found", operator: "kernel" });
    await new Promise((r) => setTimeout(r, 5));
    expect(await check(headers, { keyStore, fetchKeyDirectory })).toMatchObject({ outcome: "verified", keyset: "fresh" });
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(1);
  });

  it("verifies the very same request when it may wait for the new copy", async () => {
    const keyStore = await kernelKeys({ ...key.jwk, exp: NOW - 600 }, NOW - 1800);
    const fetchKeyDirectory = vi.fn(async () => directory([{ ...key.jwk, exp: NOW + 3600 }]));
    expect(await check(await fromKernel(), { keyStore, fetchKeyDirectory, waitForKeys: true })).toMatchObject({ outcome: "verified" });
  });

  it("asks at most once a minute while the signer keeps sending an old copy", async () => {
    const keyStore = await kernelKeys({ ...key.jwk, exp: NOW - 600 }, NOW - 1800);
    const fetchKeyDirectory = vi.fn(async () => directory([{ ...key.jwk, exp: NOW - 600 }]));
    for (const sec of [0, 1, 30, 59, 61]) {
      const opts = { keyStore, fetchKeyDirectory, waitForKeys: true, nowMs: (NOW + sec) * 1000 };
      expect(await check(await fromKernel({ nowSec: NOW + sec }), opts), `${sec} s`).toMatchObject({ outcome: "unverified", reason: "key-not-found" });
    }
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a cache on the way has already kept the answer for a while", { "cache-control": "max-age=3600", age: "2400" }, undefined, 1200],
    ["the key runs out before the answer does", { "cache-control": "max-age=3600" }, 900, 900],
    ["a key that ran out long ago says nothing about the others", { "cache-control": "max-age=3600" }, -900, 3600],
    ["nothing shortens it", { "cache-control": "max-age=3600" }, undefined, 3600],
  ])("keeps the keys no longer than they are good for: %s", async (_name, headers: Record<string, string>, expIn, lifetimeSec) => {
    const keyStore = new SignerKeyStore();
    const other = await makeKey();
    const fetchKeyDirectory = vi.fn(async () => directory([key.jwk, { ...other.jwk, ...(expIn === undefined ? {} : { exp: NOW + expIn }) }], headers));
    const at = async (sec: number) => (await check(await fromKernel({ nowSec: NOW + sec }), { keyStore, fetchKeyDirectory, waitForKeys: true, nowMs: (NOW + sec) * 1000 }))?.outcome;
    expect(await at(0)).toBe("verified");
    expect(await at(Math.floor(lifetimeSec * 0.88))).toBe("verified"); // Lifetimes vary by a tenth, so that not every server asks at once.
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(1);
    expect(await at(Math.ceil(lifetimeSec * 1.12))).toBe("verified");
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(2);
  });
});

describe("signatures that are not ours to judge", () => {
  const params = `created=${NOW - 5};expires=${NOW + 300};nonce="n1"`;
  const strangers: Array<[string, Record<string, string>]> = [
    ["a payment scheme", { "signature-input": `sig2=("@authority" "@path");${params};keyid="k";alg="rsa-pss-sha256";tag="agent-browser-auth"`, signature: "sig2=:AAAA:" }],
    ["a signature without a purpose", { "signature-input": `sig1=("@authority");${params};keyid="k"`, signature: "sig1=:AAAA:" }],
    ["an older kind, as social networks send it", { signature: 'keyId="https://social.example/actor#main-key",headers="(request-target) host date",signature="AAAA"' }],
  ];

  it.each(strangers)("%s is no Web Bot Auth signature: nothing recorded, nobody accused", async (_name, headers) => {
    const verified = cloudflareVerdict({ verifiedBotCategory: "AI Assistant", botManagement: { verifiedBot: true } });
    for (const edge of [undefined, verified]) {
      const { event } = await explainRequest(
        { method: "GET", url: SHOP, headers: new Headers({ "user-agent": "Mozilla/5.0 Chrome/146.0.0.0", ...headers }) },
        { publicHosts: ["shop.example"], nowMs: () => NOW * 1000, platform: { platform: "cloudflare", edge } },
      );
      expect(event!.signature).toBeNull();
      expect(event!.conflicts ?? []).toEqual([]);
      expect(event!.identity?.status).toBe(edge ? "verified" : undefined);
    }
  });

  it("another scheme next to a named signer proves nothing and disproves nothing", async () => {
    const headers = await signed({ params: `${params};keyid="${key.thumbprint}";tag="agent-browser-auth"` });
    expect(await check(headers)).toMatchObject({ outcome: "unverified", reason: "missing-tag", signer: "https://chatgpt.com" });
  });

  it("a Web Bot Auth signature that names no signer is still incomplete", async () => {
    const headers = await signed();
    headers.delete("signature-agent");
    expect(await check(headers)).toMatchObject({ outcome: "invalid", reason: "incomplete-headers" });
  });

  it("a signature that cannot be Ed25519, sent without its algorithm, is unverified", async () => {
    const headers = await signed({ params: `${params};keyid="${key.thumbprint}";tag="web-bot-auth"` });
    headers.set("signature", `sig1=:${btoa("r".repeat(256))}:`); // as long as an RSA signature
    const evidence = await check(headers);
    expect(evidence).toMatchObject({ outcome: "unverified", reason: "algorithm-mismatch" });
    expect(evidence?.alg).toBeUndefined();
    // Whoever says Ed25519 has to send 64 bytes.
    headers.set("signature-input", headers.get("signature-input")!.replace(";tag", ';alg="ed25519";tag'));
    expect(await check(headers)).toMatchObject({ outcome: "invalid", reason: "malformed-signature" });
  });
});

describe("a request that names several signers", () => {
  const both = ['one="https://other.example", two="https://chatgpt.com"', 'two="https://chatgpt.com", one="https://other.example"'];
  const covered = ['"signature-agent";key="one" "signature-agent";key="two"', '"signature-agent";key="two" "signature-agent";key="one"'];

  it("finds the one that signed, in whatever order they are listed", async () => {
    for (const agent of both) {
      for (const components of [...covered, '"signature-agent"']) {
        for (const label of ["two", "sig1"]) {
          const headers = await signed({ agent, components: `"@authority" ${components}`, label });
          expect(await check(headers), `${label}: ${components}`).toMatchObject({ outcome: "verified", signer: "https://chatgpt.com" });
        }
      }
    }
  });

  it("goes by the signature's own label, so a stranger's signature is not held against a known signer", async () => {
    const stranger = await makeKey();
    for (const agent of both) {
      const headers = await signed({ key: stranger, agent, components: `"@authority" ${covered[0]}`, label: "one" });
      expect(await check(headers)).toMatchObject({ outcome: "unverified", reason: "signer-not-allowlisted", signer: "https://other.example" });
    }
  });

  it("a signer that is listed but not covered gets no credit", async () => {
    const headers = await signed({ agent: both[0], components: '"@authority" "signature-agent";key="one"', label: "sig1" });
    expect(await check(headers)).toMatchObject({ outcome: "unverified", reason: "signer-not-allowlisted" });
  });
});

describe("strict parsing and coverage", () => {
  const base = `created=${NOW - 5};expires=${NOW + 300}`;

  it("accepts a correct signature, so the refusals below mean something", async () => {
    expect(await check(await signed())).toMatchObject({ outcome: "verified", operator: "openai", alg: "ed25519", keyset: "fresh" });
  });

  it.each([
    ["signature-agent not covered", { components: '"@authority"' }, "signature-agent-not-covered"],
    ["authority not covered", { components: '"signature-agent"' }, "authority-not-covered"],
    ["no tag", { params: "NOTAG" }, "missing-tag"],
    ["no keyid", { params: "NOKEY" }, "missing-keyid"],
    ["created in the future", { params: "FUTURE" }, "not-yet-valid"],
  ])("refuses: %s", async (_name, over: Partial<SignOptions>, reason) => {
    const kid = `keyid="${key.thumbprint}"`;
    const params: Record<string, string> = {
      NOTAG: `${base};${kid}`,
      NOKEY: `${base};tag="web-bot-auth"`,
      FUTURE: `created=${NOW + 3600};expires=${NOW + 3900};${kid};tag="web-bot-auth"`,
    };
    const headers = await signed({ ...over, ...(over.params ? { params: params[over.params] } : {}) });
    expect(await check(headers)).toMatchObject({ outcome: "invalid", reason });
  });

  it("what this version cannot check is unverified, not a fake", async () => {
    // RSA is a valid choice in RFC 9421, and the signer may be genuine.
    for (const alg of ["rsa-pss-sha512", "ecdsa-p256-sha256"]) {
      const headers = await signed({ params: `${base};keyid="${key.thumbprint}";alg="${alg}";tag="web-bot-auth"` });
      expect(await check(headers), alg).toMatchObject({ outcome: "unverified", reason: "algorithm-mismatch", signer: "https://chatgpt.com" });
    }
  });

  it("an agent with an expired signature is still an agent, not a person's browser", async () => {
    const expired = `created=${NOW - 7200};expires=${NOW - 3600};keyid="${key.thumbprint}";tag="web-bot-auth"`;
    const rsa = `${base};keyid="${key.thumbprint}";alg="rsa-pss-sha512";tag="web-bot-auth"`;
    for (const params of [expired, rsa]) {
      const headers = await signed({ params, headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", accept: "text/html", "accept-language": "en", "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
      const { event } = await explainRequest({ method: "GET", url: SHOP, headers }, { publicHosts: ["shop.example"], nowMs: () => NOW * 1000 });
      expect((event as RequestEvent).identity, params).toMatchObject({ name: "ChatGPT agent", status: "claimed" });
      expect((event as RequestEvent).hint, params).toBe("ai_agent");
    }
  });

  it("refuses duplicate components, and does not guess about request-response parameters", async () => {
    for (const [components, reason, outcome] of [
      ['"@authority" "@authority" "signature-agent"', "duplicate-component", "invalid"],
      ['"@authority";req "signature-agent"', "unsupported-component", "unverified"],
      ['"@authority" "signature-agent" "accept";sf', "unsupported-component", "unverified"],
    ]) {
      const headers = await signed();
      headers.set("signature-input", `sig1=(${components});${base};keyid="${key.thumbprint}";tag="web-bot-auth"`);
      expect(await check(headers), components).toMatchObject({ outcome, reason });
    }
  });

  it("matches the signer's exact URL, not its host", async () => {
    for (const agent of ["https://chatgpt.com/evil/keys.json", "https://chatgpt.com:8443", "https://chatgpt.com.evil.example", "https://sub.chatgpt.com"]) {
      expect(await check(await signed({ agent: `"${agent}"` })), agent).toMatchObject({ outcome: "unverified", reason: "signer-not-allowlisted" });
    }
    expect(await check(await signed({ agent: '"http://chatgpt.com"' }))).toMatchObject({ outcome: "invalid", reason: "malformed-signature-agent" });
  });

  it("detects any change to a covered component, and any flipped signature bit", async () => {
    const components = '"@authority" "@method" "@path" "@query" "signature-agent" "accept"';
    const url = "https://shop.example/a?b=1";
    const headers = await signed({ url, components, headers: { accept: "text/html" } });
    expect(await check(headers, {}, url)).toMatchObject({ outcome: "verified" });
    expect(await check(headers, { method: "POST" }, url)).toMatchObject({ reason: "signature-mismatch" });
    expect(await check(headers, {}, "https://shop.example/b?b=1")).toMatchObject({ reason: "signature-mismatch" });
    expect(await check(headers, {}, "https://shop.example/a?b=2")).toMatchObject({ reason: "signature-mismatch" });
    const tampered = new Headers(headers);
    tampered.set("accept", "*/*");
    expect(await check(tampered, {}, url)).toMatchObject({ reason: "signature-mismatch" });

    const good = await signed();
    const bytes = parseSignatureBytes(good.get("signature")!, "sig1")!;
    for (let bit = 0; bit < 512; bit += 37) {
      const copy = bytes.slice();
      copy[bit >> 3]! ^= 1 << (bit & 7);
      good.set("signature", `sig1=:${btoa(String.fromCharCode(...copy))}:`);
      expect(await check(good), `bit ${bit}`).toMatchObject({ outcome: "invalid", reason: "signature-mismatch" });
    }
  });

  it("verifies paths exactly as sent, before URL normalization", async () => {
    const url = "https://shop.example/a{b}";
    const headers = await signed({ url, target: "/a{b}?q='x'", components: '"@authority" "@path" "@query" "signature-agent"' });
    expect(await check(headers, { rawTarget: "/a{b}?q='x'" }, `${url}?q='x'`)).toMatchObject({ outcome: "verified" });
  });

  it("ignores Signature-Agent members that carry parameters, as the draft requires", async () => {
    const headers = await signed({ agent: 'g="https://chatgpt.com";v=1', components: '"@authority" "signature-agent";key="g"' });
    expect(await check(headers)).toMatchObject({ outcome: "invalid", reason: "malformed-signature-agent" });
  });
});

describe("evidence that lets a backend detect a replay", () => {
  it("reports nonce, key thumbprint, validity, coverage and a signature hash", async () => {
    const headers = await signed({ params: `created=${NOW - 5};expires=${NOW + 300};nonce="n-123";keyid="${key.thumbprint}";tag="web-bot-auth"` });
    const a = await check(headers);
    expect(a).toMatchObject({
      outcome: "verified",
      signer: "https://chatgpt.com",
      nonce: "n-123",
      keyThumbprint: key.thumbprint,
      created: NOW - 5,
      expires: NOW + 300,
      coveredComponents: ["@authority", "signature-agent"],
      authority: "shop.example",
      keysetFetchedAt: NOW,
    });
    expect(a?.sigHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await check(headers))?.sigHash).toBe(a?.sigHash); // same bytes, same hash: a replay is visible
    expect(a?.proof).toBeUndefined();
  });

  it("never lets covered cookies, credentials or queries reach the event", async () => {
    const keyStore = new SignerKeyStore();
    const fetchKeyDirectory = async () => new Response("", { status: 503 });
    const url = "https://shop.example/a?email=jane%40example.com";
    const secret = { cookie: "session=top-secret", authorization: "Bearer top-secret" };
    for (const extra of ['"cookie"', '"authorization"', '"@query"', '"@target-uri"', '"@path"']) {
      const headers = await signed({ url, headers: secret, components: `"@authority" "signature-agent" ${extra}` });
      const ev = await check(headers, { keyStore, fetchKeyDirectory }, url);
      expect(ev?.reason, extra).toBe("directory-unavailable");
      expect(ev?.proof, extra).toBeUndefined();
      expect(JSON.stringify(ev), extra).not.toMatch(/top-secret|jane/);
    }
    // With nothing private covered, the backend gets what it needs to finish the check.
    const ev = await check(await signed(), { keyStore, fetchKeyDirectory });
    expect(ev?.proof?.base).toContain('"@authority": shop.example');
  });
});

describe("finding the key", () => {
  it("matches by computed thumbprint whether the kid is missing or arbitrary", async () => {
    for (const jwk of [{ ...key.jwk, kid: undefined }, { ...key.jwk, kid: "2026-key" }]) {
      const keyStore = new SignerKeyStore();
      expect(await check(await signed(), { keyStore, waitForKeys: true, fetchKeyDirectory: async () => directory([jwk]) })).toMatchObject({ outcome: "verified" });
    }
  });

  it("a kid copied from another key does not redirect the lookup", async () => {
    const evil = await makeKey();
    const keyStore = new SignerKeyStore();
    const fetchKeyDirectory = async () => directory([{ ...evil.jwk, kid: key.thumbprint }]);
    expect(await check(await signed(), { keyStore, waitForKeys: true, fetchKeyDirectory })).toMatchObject({ outcome: "unverified", reason: "key-not-found" });
  });
});

describe("several signatures, bounded work", () => {
  it("an unknown signature listed first does not hide a valid one", async () => {
    const other = await makeKey();
    const good = await signed({ label: "b" });
    const bad = await sign({ key: other, url: SHOP, nowSec: NOW, label: "a" });
    const headers = new Headers({
      "signature-agent": '"https://chatgpt.com"',
      "signature-input": `${bad.get("signature-input")}, ${good.get("signature-input")}`,
      signature: `${bad.get("signature")}, ${good.get("signature")}`,
    });
    expect(await check(headers)).toMatchObject({ outcome: "verified", label: "b" });
  });

  it("caps header size and stays fast on hostile input", async () => {
    const big = await signed();
    big.set("signature-agent", `"https://chatgpt.com", ${"x".repeat(9000)}`);
    expect(await check(big)).toMatchObject({ outcome: "invalid", reason: "headers-too-large" });

    const members = Array.from({ length: 400 }, (_, i) => `k${i}="v"`).join(", ");
    const comps = Array.from({ length: 30 }, (_, i) => `"x-d";key="k${i}"`).join(" ");
    const headers = await signed({ headers: { "x-d": members }, components: `"@authority" "signature-agent" ${comps}` });
    const start = performance.now();
    for (let i = 0; i < 20; i++) expect(await check(headers)).toMatchObject({ outcome: "verified" });
    expect((performance.now() - start) / 20).toBeLessThan(150); // parsing once per component took over 600 ms
  });
});

describe("identity comes from whoever proved it", () => {
  const nav = { accept: "text/html", "accept-language": "en", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const run = async (headers: HeadersInit, edge?: EdgeVerdict, clientIp?: string) =>
    (
      await explainRequest(
        { method: "GET", url: SHOP, headers: new Headers(headers) },
        { platform: { platform: "node", clientIp, edge }, publicHosts: ["shop.example"], nowMs: () => NOW * 1000 },
      )
    ).event!;

  it("junk or unproven signatures do not switch off spoof detection", async () => {
    const junk = { "signature-agent": '"https://chatgpt.com"', "signature-input": 's=("@authority");tag="web-bot-auth"', signature: "s=:AAAA:" };
    const spoofedIp = "198.51.100.77";
    const plain = await run({ "user-agent": DUCKDUCKBOT }, undefined, spoofedIp);
    const masked = await run({ "user-agent": DUCKDUCKBOT, ...junk }, undefined, spoofedIp);
    expect(plain.identity?.status).toBe("mismatch");
    expect(masked.identity).toMatchObject({ status: "mismatch", name: "DuckDuckBot" });
    expect(masked.hint).toBe("automation");
    expect(masked.signature?.outcome).toBe("invalid");
  });

  it("a verified signature wins and reports the User-Agent as a separate claim", async () => {
    await defaultKeyStore.prime(chatgpt, [key.jwk], 600_000, NOW * 1000);
    const headers = await signed({ headers: { "user-agent": "GPTBot/1.2" } });
    expect(await run(headers)).toMatchObject({
      identity: { status: "verified", edgeCheck: { method: "signature", result: "match" }, name: "ChatGPT agent" },
      hint: "ai_agent",
      uaClaim: "GPTBot",
    });
    const conflicting = await signed({ headers: { "user-agent": GOOGLEBOT } });
    expect((await run(conflicting)).conflicts).toContain("ua_vs_signature");
  });

  it("a platform-verified SEO crawler that writes GPTBot does not become verified GPTBot", async () => {
    const edge = cloudflareVerdict({ verifiedBotCategory: "Search Engine Optimization", botManagement: { verifiedBot: true } });
    const ev = await run({ "user-agent": "GPTBot/1.2" }, edge);
    expect(ev.identity).toMatchObject({ status: "verified", edgeCheck: { method: "platform", result: "match" }, name: "cloudflare verified bot" });
    expect(ev.identity?.operator).toBeUndefined();
    expect(ev.hint).toBe("other_bot");
    expect(ev.uaClaim).toBe("GPTBot");
    expect(ev.conflicts).toContain("ua_vs_platform");
  });

  it("a Cloudflare category without botManagement is a platform verdict", async () => {
    const ev = await run({ "user-agent": "Something/1.0" }, cloudflareVerdict({ verifiedBotCategory: "AI Crawler" }));
    expect(ev).toMatchObject({ identity: { status: "verified", edgeCheck: { method: "platform" } }, hint: "ai_training_crawler" });
  });

  it("a platform impersonation verdict is a mismatch, but only from a channel that was vouched for", async () => {
    const h = new Headers({ "x-vercel-bot-status": "impersonation", "x-vercel-claimed-bot-name": "Googlebot" });
    expect((await run({ "user-agent": GOOGLEBOT }, vercelVerdict(h, true))).identity).toMatchObject({ status: "mismatch", edgeCheck: { method: "platform", result: "miss" } });
    expect((await run({ "user-agent": GOOGLEBOT }, vercelVerdict(h, false))).identity?.status).toBe("claimed");
    expect((await run({ "user-agent": GOOGLEBOT }, { platform: "vercel", channel: "platform_header", bot: { status: "verified", name: "Googlebot" } })).identity?.status).toBe("claimed");
  });

  it("naming a signer without proof is a claim, never a pending human", async () => {
    const ev = await run({ ...nav, "user-agent": "Mozilla/5.0 Chrome/159.0.0.0", "signature-agent": '"https://chatgpt.com"' });
    expect(ev.signature).toMatchObject({ outcome: "invalid", reason: "incomplete-headers" });
    expect(ev.identity).toMatchObject({ status: "claimed", name: "ChatGPT agent" });
    expect(ev.hint).toBe("ai_agent");
  });
});

describe("structured fields limits", () => {
  it("rejects over-long numbers and keeps the largest legal ones", () => {
    for (const bad of ["1234567890123456", "1234567890123.1", "1.2345", "1.", "-"]) expect(parseSfItem(bad), bad).toBeNull();
    for (const ok of ["999999999999999", "123456789012.123", "-1"]) expect(parseSfItem(ok), ok).not.toBeNull();
  });
});

describe("RFC 9421 vectors", () => {
  it("B.2.6: verifies the published Ed25519 example", async () => {
    const headers = new Headers({ date: "Tue, 20 Apr 2021 02:07:55 GMT", "content-type": "application/json", "content-length": "18" });
    const input = 'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"';
    const sig = "sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:";
    const p = parseSignatureInputs(input)[0]!;
    const built = buildSignatureBase({ method: "POST", scheme: "https", authority: "example.com", target: "/foo?param=Value&Pet=dog", headers }, p.components, p.signatureParams);
    if (!built.ok) throw new Error(built.reason);
    const pub = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs" }, { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, pub, parseSignatureBytes(sig, "sig-b26") as BufferSource, new TextEncoder().encode(built.base));
    expect(ok).toBe(true);
  });

  it("2.1.2: serializes dictionary members strictly", () => {
    const headers = new Headers({ "example-dict": "a=1,    b=2;x=1;y=2,   c=(a   b   c), d" });
    const p = parseSignatureInputs('s=("example-dict";key="a" "example-dict";key="d" "example-dict";key="b" "example-dict";key="c")')[0]!;
    const built = buildSignatureBase({ method: "GET", scheme: "https", authority: "a.example", target: "/", headers }, p.components, p.signatureParams);
    if (!built.ok) throw new Error(built.reason);
    expect(built.base.split("\n").slice(0, 4)).toEqual([
      '"example-dict";key="a": 1',
      '"example-dict";key="d": ?1',
      '"example-dict";key="b": 2;x=1;y=2',
      '"example-dict";key="c": (a b c)',
    ]);
  });
});

describe("found by scripts/mutate.mjs: rules that no test guarded", () => {
  it("a key outside its own validity verifies nothing, and accuses nobody", async () => {
    for (const [limits, outcome] of [[{ exp: NOW - 3600 }, "unverified"], [{ nbf: NOW + 3600 }, "unverified"], [{ nbf: NOW - 10, exp: NOW + 10 }, "verified"]] as const) {
      const s = new SignerKeyStore();
      await s.prime(chatgpt, [{ ...key.jwk, ...limits }], 600_000, NOW * 1000);
      expect((await check(await signed(), { keyStore: s }))!.outcome, JSON.stringify(limits)).toBe(outcome);
    }
  });

  it("old keys help for 24 hours when the directory is down, and not for ever", async () => {
    const fetchKeyDirectory = async () => new Response("", { status: 503 });
    for (const [hours, reason] of [[23, undefined], [25, "directory-unavailable"]] as const) {
      const s = new SignerKeyStore();
      await s.prime(chatgpt, [key.jwk], 0, (NOW - hours * 3600) * 1000);
      expect((await check(await signed(), { keyStore: s, fetchKeyDirectory }))!.reason).toBe(reason);
    }
  });

  it("an error inside the verifier becomes evidence, not a lost event", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = { lookup: () => { throw new Error("bug"); } } as unknown as SignerKeyStore;
    expect(await check(await signed(), { keyStore: broken })).toEqual({ outcome: "invalid", reason: "verifier-error" });
  });
});

describe("v0.3.0 Web Bot Auth & key-store hardening", () => {
  it("normalizes up to 128 raw JWKs before hitting MAX_KEYS and prevents max-age=0 refresh floods", async () => {
    const junkKeys = Array.from({ length: 40 }, () => ({ kty: "OKP", crv: "Ed25519", x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }));
    const fetchKeyDirectory = vi.fn(async () => directory([...junkKeys, key.jwk], { "cache-control": "max-age=0" }));
    const s = new SignerKeyStore();
    expect(await check(await signed(), { keyStore: s, fetchKeyDirectory, waitForKeys: true })).toMatchObject({ outcome: "verified" });
    // Even with max-age=0, invented keyids still wait 60s before re-fetching.
    for (let i = 0; i < 5; i++) {
      await check(await signed({ params: `created=${NOW - 5};expires=${NOW + 300};keyid="unknown-${i}";tag="web-bot-auth"` }), {
        keyStore: s, fetchKeyDirectory, waitForKeys: true, nowMs: (NOW + 10) * 1000,
      });
    }
    expect(fetchKeyDirectory).toHaveBeenCalledTimes(1);
    // Non-200 and wrong content-type cancel response bodies.
    const cancel = vi.fn(async () => {});
    await check(await signed(), { keyStore: new SignerKeyStore(), fetchKeyDirectory: async () => ({ status: 503, body: { cancel } } as unknown as Response), waitForKeys: true });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("restricts proof emission for unallowlisted signature-agent members and invalid content-digest, and hashes long nonces", async () => {
    const emptyStore = new SignerKeyStore();
    const fetchKeyDirectory = async () => new Response("", { status: 503 });
    // Unallowlisted member alongside allowlisted member suppresses proof when covered as a dict or unallowlisted key.
    const mixedDict = await signed({ agent: 'a="https://chatgpt.com", b="https://untrusted.example"', components: '"@authority" "signature-agent"', label: "a" });
    expect((await check(mixedDict, { keyStore: emptyStore, fetchKeyDirectory }))?.proof).toBeUndefined();
    const keyedBad = await signed({ agent: 'a="https://chatgpt.com", b="https://untrusted.example"', components: '"@authority" "signature-agent";key="b"', label: "b" });
    expect((await check(keyedBad, { keyStore: emptyStore, fetchKeyDirectory }))?.proof).toBeUndefined();
    // Non-binary content-digest suppresses proof; SF binary content-digest allows proof.
    const badDigest = await signed({ components: '"@authority" "signature-agent" "content-digest"', headers: { "content-digest": "sha-256=not-binary" } });
    expect((await check(badDigest, { keyStore: emptyStore, fetchKeyDirectory }))?.proof).toBeUndefined();
    const goodDigest = await signed({ components: '"@authority" "signature-agent" "content-digest"', headers: { "content-digest": "sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:" } });
    expect((await check(goodDigest, { keyStore: emptyStore, fetchKeyDirectory }))?.proof?.base).toContain('"content-digest"');

    // Long nonce (>128 chars) is SHA-256 hashed to 43 base64url chars.
    const longNonce = "n".repeat(200);
    const ev = await check(await signed({ params: `created=${NOW - 5};expires=${NOW + 300};nonce="${longNonce}";keyid="${key.thumbprint}";tag="web-bot-auth"` }));
    expect(ev?.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ev?.nonce).not.toBe(longNonce);
  });

  it("parses proxy-merged string + dictionary Signature-Agent headers and preserves platform signed category actor", async () => {
    expect(parseSignatureAgents('"https://other.example", g="https://agent.bot.goog"')).toEqual([
      { url: "https://other.example" },
      { key: "g", url: "https://agent.bot.goog" },
    ]);
    const edge = cloudflareVerdict({ verifiedBotCategory: "Search Engine Crawler", botManagement: { verifiedBot: true, signedAgent: true } });
    const { event } = await explainRequest(
      { method: "GET", url: SHOP, headers: new Headers({ "user-agent": "Custom/1.0" }) },
      { platform: { platform: "cloudflare", edge } },
    );
    expect(event?.identity).toMatchObject({ status: "verified", class: "search_crawler", edgeCheck: { method: "signature", result: "match" } });
  });
});
