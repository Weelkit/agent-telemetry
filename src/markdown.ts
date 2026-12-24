/**
 * Markdown for agents, at the same address as the page: `@weelkit/agent-telemetry/markdown`.
 *
 * ```ts
 * const { response } = await negotiateMarkdownResponse(request, () => renderPage(request));
 * ```
 *
 * People keep getting HTML. A program that asks for `text/markdown` at least as strongly as for
 * `text/html` gets Markdown. Caches keep the two apart by `Vary: Accept`. If yours ignores that header
 * for HTML, as Cloudflare's does, set `cdnVaryUnsafe`.
 */

import { attempt, prepare } from "./detached";
import { htmlToMarkdown } from "./html";
import { prefersMarkdown } from "./hygiene";

export interface MarkdownNegotiationOptions {
  /** Markdown you already have for a path. When it returns some, the page is not rendered at all. */
  prebuiltResolver?: (pathname: string) => Promise<string | null> | string | null;
  /** Larger pages are not converted. Default 2 MiB. */
  maxHtmlBytes?: number;
  /**
   * Tells agents that Markdown exists, with a `Link: rel="alternate"` header on HTML pages. By default it
   * names the page's own address. If you serve `/page.md` too, return that path.
   */
  alternateLink?: false | ((pathname: string) => string);
  /** Send Markdown with `Cache-Control: private`, for a CDN that ignores `Vary: Accept`. Default false. */
  cdnVaryUnsafe?: boolean;
}

export interface MarkdownConversionResult {
  markdown: string;
  /** Rough: one token per four characters. */
  markdownTokensEstimate: number;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function htmlToAgentMarkdown(html: string): MarkdownConversionResult {
  const markdown = htmlToMarkdown(html);
  return { markdown, markdownTokensEstimate: estimateTokens(markdown) };
}

function varyByAccept(headers: Headers): void {
  const names = (headers.get("vary") ?? "").split(",").map((s) => s.trim().toLowerCase());
  if (!names.includes("accept") && !names.includes("*")) headers.append("vary", "Accept");
}

/** Weak, because a new version of this package may convert the same page a little differently. */
function markdownEtag(etag: string | null): string | null {
  const value = /^\s*(?:W\/)?"([^"]*)"\s*$/.exec(etag ?? "")?.[1];
  return value === undefined ? null : `W/"${value}-md"`;
}

function rebuild(body: BodyInit | null, res: Response, change: (headers: Headers) => void): Response {
  const headers = new Headers(res.headers);
  change(headers);
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/** Reads up to `max` bytes. When there are more, gives back a stream that still has all of them. */
async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<{ bytes: Uint8Array } | { stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size <= max) continue;
    return {
      stream: new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = chunks.length > 0 ? { done: false, value: chunks.shift()! } : await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value!);
        },
        cancel: (reason) => reader.cancel(reason),
      }),
    };
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes };
}

/** The page as text, or null when it cannot be read with certainty. */
async function toText(bytes: Uint8Array, contentType: string, max: number): Promise<string | null> {
  let plain = bytes;
  try {
    // `fetch` unpacks bodies but keeps the header, so the bytes decide and not Content-Encoding.
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const unpacked = await readUpTo(new Response(bytes as BodyInit).body!.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>), max);
      if (!("bytes" in unpacked)) {
        void unpacked.stream.cancel().catch(() => {});
        return null;
      }
      plain = unpacked.bytes;
    }
    const charset = /charset\s*=\s*"?([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8";
    return new TextDecoder(charset, { fatal: true }).decode(plain);
  } catch {
    return null; // Brotli, or a wrong charset.
  }
}

export async function negotiateMarkdownResponse(
  req: Request,
  renderHtml: () => Promise<Response>,
  opts: MarkdownNegotiationOptions = {},
): Promise<{ response: Response; variant: "html" | "markdown" }> {
  const { pathname } = new URL(req.url);
  const wanted = req.method.toUpperCase() === "GET" && prefersMarkdown(req.headers.get("accept"));

  if (wanted && opts.prebuiltResolver) {
    const { prebuiltResolver } = opts;
    const prebuilt = (await prepare(async () => prebuiltResolver(pathname)))?.trim();
    if (prebuilt) {
      const headers = new Headers({ "content-type": "text/markdown; charset=utf-8", "x-markdown-tokens": String(estimateTokens(prebuilt)), vary: "Accept" });
      if (opts.cdnVaryUnsafe) headers.set("cache-control", "private");
      return { response: new Response(prebuilt, { headers }), variant: "markdown" };
    }
  }

  const res = await renderHtml();
  const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
  if (res.status === 304) return { response: rebuild(null, res, varyByAccept), variant: "html" };
  if (res.status !== 200 || !contentType.includes("text/html")) return { response: res, variant: "html" };

  const asHtml = (body: BodyInit | null) => ({
    response: rebuild(body, res, (headers) => {
      varyByAccept(headers);
      if (opts.alternateLink !== false) headers.append("link", `<${attempt(() => (opts.alternateLink ? opts.alternateLink(pathname) : undefined)) ?? pathname}>; rel="alternate"; type="text/markdown"`);
    }),
    variant: "html" as const,
  });
  if (!wanted || !res.body) return asHtml(res.body);

  const etag = markdownEtag(res.headers.get("etag"));
  const asMarkdown = (body: string | null, change?: (headers: Headers) => void) => ({
    response: rebuild(body, body === null ? new Response(null, { status: 304, headers: res.headers }) : res, (headers) => {
      // All of these describe the bytes of the HTML version.
      for (const name of ["content-length", "content-encoding", "content-md5", "digest", "content-digest", "repr-digest", "accept-ranges", "etag"]) headers.delete(name);
      headers.set("content-type", "text/markdown; charset=utf-8");
      if (etag) headers.set("etag", etag);
      if (opts.cdnVaryUnsafe) headers.set("cache-control", "private");
      varyByAccept(headers);
      change?.(headers);
    }),
    variant: "markdown" as const,
  });
  if (etag && (req.headers.get("if-none-match") ?? "").split(",").some((v) => v.trim() === etag)) {
    void res.body.cancel().catch(() => {});
    return asMarkdown(null);
  }

  const max = opts.maxHtmlBytes ?? 2 * 1024 * 1024;
  if (Number(res.headers.get("content-length")) > max) return asHtml(res.body);
  const read = await readUpTo(res.body, max);
  if (!("bytes" in read)) return asHtml(read.stream);
  const html = await toText(read.bytes, contentType, max);
  if (html === null) return asHtml(read.bytes as BodyInit);
  // Markdown is shorter than its page. If it is much longer, somebody built the page to make it so.
  const converted = attempt(() => htmlToAgentMarkdown(html));
  if (!converted || converted.markdown.length > 2 * Math.max(html.length, 32_768)) return asHtml(read.bytes as BodyInit);
  return asMarkdown(converted.markdown, (headers) => headers.set("x-markdown-tokens", String(converted.markdownTokensEstimate)));
}
