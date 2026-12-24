import { buildSignatureBase, bytesToBase64, ed25519Thumbprint, parseSignatureInputs } from "./internal";

export interface TestKey {
  privateKey: CryptoKey;
  jwk: { kty: string; crv: string; x: string; kid?: string };
  thumbprint: string;
}

export async function makeKey(kid?: string): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    jwk: { kty: "OKP", crv: "Ed25519", x: pub.x!, ...(kid ? { kid } : {}) },
    thumbprint: await ed25519Thumbprint(pub.x!),
  };
}

export interface SignOptions {
  key: TestKey;
  /** The URL the signer believes it is calling. */
  url: string;
  agent?: string;
  components?: string;
  params?: string;
  nowSec: number;
  label?: string;
  method?: string;
  headers?: Record<string, string>;
  /** Request target as signed, when it differs from the URL's normalized form. */
  target?: string;
}

/** Signs exactly as a remote agent would and returns the request headers. */
export async function sign(o: SignOptions): Promise<Headers> {
  const label = o.label ?? "sig1";
  const agent = o.agent ?? '"https://chatgpt.com"';
  const params = o.params ?? `created=${o.nowSec - 5};expires=${o.nowSec + 300};keyid="${o.key.thumbprint}";alg="ed25519";tag="web-bot-auth"`;
  const input = `${label}=(${o.components ?? '"@authority" "signature-agent"'});${params}`;
  const headers = new Headers({ ...o.headers, "signature-agent": agent, "signature-input": input });
  const url = new URL(o.url);
  const parsed = parseSignatureInputs(input)[0]!;
  const built = buildSignatureBase(
    { method: o.method ?? "GET", scheme: url.protocol.slice(0, -1), authority: url.host, target: o.target ?? `${url.pathname}${url.search}`, headers },
    parsed.components,
    parsed.signatureParams,
  );
  if (!built.ok) throw new Error(`cannot build signature base: ${built.reason}`);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, o.key.privateKey, new TextEncoder().encode(built.base));
  headers.set("signature", `${label}=:${bytesToBase64(new Uint8Array(sig))}:`);
  return headers;
}

export function directory(keys: unknown[], headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify({ keys }), {
    status,
    headers: { "content-type": "application/http-message-signatures-directory+json", ...headers },
  });
}
