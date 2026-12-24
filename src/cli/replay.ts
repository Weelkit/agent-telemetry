/** Requests that `inspect` can send to a server on this computer, made up to look like well-known visitors. */

import http from "node:http";
import { ed25519Thumbprint } from "../keys";
import { DEFAULT_IP_SNAPSHOT, type SignerEntry } from "../registry";
import { buildSignatureBase, bytesToBase64, parseSignatureInputs } from "../rfc9421";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)";
const DUCKDUCKBOT = "DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)";
const AGENT_URL = "https://agent.example";

/** A key pair that exists only while `inspect` runs, and the signer entry that belongs to it. */
export async function demoSigner() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const { x } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string };
  const keyid = await ed25519Thumbprint(x);
  const entry: SignerEntry = {
    id: "demo", name: "DemoAgent", operator: "inspect", actor: "ai_agent", agentUrls: [AGENT_URL],
    directoryUrl: `${AGENT_URL}/.well-known/http-message-signatures-directory`, kidMode: "thumbprint",
  };
  return {
    entry,
    fetchKeyDirectory: async () => Response.json({ keys: [{ kty: "OKP", crv: "Ed25519", x }] }, { headers: { "content-type": "application/http-message-signatures-directory+json" } }),
    async sign(url: URL): Promise<Record<string, string>> {
      const now = Math.floor(Date.now() / 1000);
      const nonce = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
      const input = `sig1=("@authority" "signature-agent");created=${now};expires=${now + 60};keyid="${keyid}";alg="ed25519";nonce="${nonce}";tag="web-bot-auth"`;
      const headers = { "signature-agent": `"${AGENT_URL}"`, "signature-input": input };
      const { components, signatureParams } = parseSignatureInputs(input)[0]!;
      const built = buildSignatureBase({ method: "GET", scheme: url.protocol.slice(0, -1), authority: url.host, target: url.pathname, headers: new Headers(headers) }, components, signatureParams);
      if (!built.ok) throw new Error(built.reason);
      const signature = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(built.base));
      return { ...headers, signature: `sig1=:${bytesToBase64(new Uint8Array(signature))}:` };
    },
  };
}
export type DemoSigner = Awaited<ReturnType<typeof demoSigner>>;

export const VISITORS = {
  gptbot: "GPTBot from its own address",
  spoofed: "Somebody pretending to be DuckDuckBot",
  claude: "Claude Code, without proof",
  signed: "Agent with a signature",
  curl: "curl",
  browser: "Chrome headers, no page event",
} as const;
export type Visitor = keyof typeof VISITORS;

async function headersFor(who: Visitor, url: URL, signer: DemoSigner): Promise<Record<string, string>> {
  switch (who) {
    case "gptbot":
      return { "user-agent": GPTBOT, accept: "*/*", "x-forwarded-for": DEFAULT_IP_SNAPSHOT.feeds["openai-gptbot"]!.cidrs[0]!.split("/")[0]! };
    case "spoofed":
      return { "user-agent": DUCKDUCKBOT, accept: "*/*", "x-forwarded-for": "1.1.1.1" };
    case "claude":
      return { "user-agent": "Claude-User (claude-code/2.1; +https://support.anthropic.com/)", accept: "text/markdown, text/html, */*" };
    case "signed":
      return { "user-agent": CHROME, accept: "text/html", ...(await signer.sign(url)) };
    case "curl":
      return { "user-agent": "curl/8.16.0", accept: "*/*" };
    case "browser":
      return { "user-agent": CHROME, accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.9", "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  }
}

/** Resolves with the status. `fetch` cannot be used: it adds headers of its own. */
export async function replay(who: Visitor, url: URL, signer: DemoSigner): Promise<number> {
  const headers = await headersFor(who, url, signer);
  return new Promise((resolve, reject) => {
    http.get(url, { headers, timeout: 5000 }, (res) => res.resume().on("end", () => resolve(res.statusCode ?? 0)))
      .on("error", reject)
      .on("timeout", function (this: http.ClientRequest) { this.destroy(new Error("no answer")); });
  });
}
