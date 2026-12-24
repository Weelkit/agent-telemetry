/**
 * R0: decides whether a request is worth an event, what it asked for, and whether it can be a page view.
 *
 * Static files, API calls and framework traffic are dropped. Pages, documents, crawler files and MCP are
 * kept. A header or query that a client can add at will must not hide it: when the request names an
 * agent, those rules are skipped.
 */

import type { Outcome, RequestInfo, Surface } from "./schema";

const STATIC_EXTENSIONS = new Set(
  "js mjs cjs css map png jpg jpeg gif webp avif svg ico woff woff2 ttf otf eot mp4 webm mp3 ogg wav wasm webmanifest".split(" "),
);
const FILE_EXTENSIONS = new Set("csv tsv zip gz tar tgz 7z rar dmg exe msi pkg deb rpm apk iso doc docx xls xlsx ppt pptx epub".split(" "));

const FRAMEWORK_PREFIXES = ["/_next/", "/__next", "/_astro/", "/_nuxt/", "/_svelte/", "/__vite", "/@vite", "/@fs/", "/cdn-cgi/", "/.well-known/acme-challenge/"];
const IGNORED_PATHS = new Set(["/healthz", "/readyz", "/livez", "/.well-known/traffic-advice"]);

const DOCUMENT_DESTS = new Set(["document", "iframe", "frame", "empty"]);

/** Files that a site never links to. Asking for one is a scan, even when a catch-all route answers 200. */
const SECRET_FILE_RE = /\/\.(?:env|git|svn|hg|aws|ssh|docker|npmrc|htpasswd|htaccess|vscode|idea|ds_store)(?:[./_-]|$)/i;
/** Common on real sites, so these count as a scan only when the site does not have them, or when nobody can know yet. */
const SCANNER_RE = /\.(?:php\d?|aspx?|jspx?|cgi|cfm)$|\/(?:wp-(?:admin|login|content|includes)|cgi-bin|phpmyadmin|actuator|vendor\/phpunit)(?:\/|$)/i;

/** Canonicalizes a request pathname (strips query, collapses duplicate slashes, removes trailing slash except root). */
export function canonicalizePath(rawPath: string): string {
  let p = (rawPath || "/").trim();
  const qIdx = p.indexOf("?");
  if (qIdx !== -1) p = p.slice(0, qIdx);
  const hIdx = p.indexOf("#");
  if (hIdx !== -1) p = p.slice(0, hIdx);
  if (!p.startsWith("/")) p = "/" + p;
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p || "/";
}

function getExtension(pathname: string): string {
  const file = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
}

export interface AcceptMediaRange {
  type: string;
  subtype: string;
  q: number;
  specificity: number;
}

/** Parses an RFC 9110 `Accept` header into media ranges with validated quality values (0.0–1.0). */
export function parseAcceptHeader(accept: string | null | undefined): AcceptMediaRange[] {
  if (!accept || !accept.trim()) return [];
  const ranges: AcceptMediaRange[] = [];

  for (const part of accept.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(";").map((s) => s.trim());
    const mediaType = segments[0]?.toLowerCase() ?? "";
    const slash = mediaType.indexOf("/");
    if (slash <= 0 || slash === mediaType.length - 1) continue;
    const type = mediaType.slice(0, slash);
    const subtype = mediaType.slice(slash + 1);

    let q = 1;
    let validQ = true;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      const eq = seg.indexOf("=");
      if (eq === -1) continue;
      const key = seg.slice(0, eq).trim().toLowerCase();
      if (key === "q") {
        const valRaw = seg.slice(eq + 1).trim();
        const parsed = Number(valRaw);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          validQ = false;
        } else {
          q = parsed;
        }
        break;
      }
    }
    if (!validQ) continue;

    const specificity = type === "*" ? 0 : subtype === "*" ? 1 : 2;
    ranges.push({ type, subtype, q, specificity });
  }

  return ranges;
}

/** Returns the RFC 9110 effective q-value for a specific media type (e.g. `text/markdown`). */
export function qualityForMediaType(accept: string | null | undefined, targetType: string): number {
  const ranges = parseAcceptHeader(accept);
  if (ranges.length === 0) return 0;
  const [tType, tSub] = targetType.toLowerCase().split("/");
  if (!tType || !tSub) return 0;

  let bestSpec = -1;
  let bestQ = 0;

  for (const r of ranges) {
    const matches =
      (r.type === tType && r.subtype === tSub) ||
      (r.type === tType && r.subtype === "*") ||
      (r.type === "*" && r.subtype === "*");
    if (!matches) continue;
    if (r.specificity > bestSpec || (r.specificity === bestSpec && r.q > bestQ)) {
      bestSpec = r.specificity;
      bestQ = r.q;
    }
  }
  return bestQ;
}

/**
 * True when the client asked for Markdown by name and ranked it at least as high as HTML. On equal
 * weight the type listed first wins: agents send `text/markdown, text/html, *\/*`.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  const ranges = parseAcceptHeader(accept);
  const mdAt = ranges.findIndex((r) => r.type === "text" && r.subtype === "markdown" && r.q > 0);
  if (mdAt === -1) return false;
  const md = ranges[mdAt]!.q;
  const htmlAt = ranges.findIndex((r) => r.type === "text" && r.subtype === "html");
  const html = qualityForMediaType(accept, "text/html");
  return md > html || (md === html && (htmlAt === -1 || mdAt < htmlAt));
}

/** Surface from a response's media type. Undefined when the type alone does not decide it. */
function surfaceFromType(type: string): Surface | "static" | undefined {
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "text/markdown" || type === "text/x-markdown") return "markdown";
  if (type === "application/pdf") return "pdf";
  if (/^application\/(?:rss|atom|rdf)\+xml$|^application\/feed\+json$/.test(type)) return "feed";
  if (/^(?:image|font|audio|video)\/|^text\/css$|javascript$|^application\/(?:wasm|manifest\+json|font-)/.test(type)) return "static";
  if (/[/+]json$|^application\/(?:x-ndjson|graphql|grpc|x-protobuf|protobuf)|^text\/event-stream$/.test(type)) return "api";
  if (/^text\/(?:csv|tab-separated-values)$|^application\/(?:zip|gzip|octet-stream|x-tar|vnd\.|msword|epub)/.test(type)) return "file";
  if (type === "text/plain") return "other";
  return undefined;
}

/**
 * Is this the MCP protocol? Many sites have a documentation page at `/mcp`, so the path alone says nothing.
 * Newer clients send `MCP-Protocol-Version`. For older ones, a POST to one of the `mcpPaths` counts, and so
 * does a request there for an event stream. Whatever is answered with a web page was not MCP.
 *
 * `mcpPaths` are canonical and in small letters, as `createObserver` stores them.
 */
export function isMcpRequest(req: { method: string; headers: Headers }, pathname: string, mcpPaths: readonly string[], contentType?: string): boolean {
  if (contentType && /html/.test(contentType)) return false;
  if (req.headers.has("mcp-protocol-version")) return true;
  const path = pathname.toLowerCase();
  if (!mcpPaths.some((p) => path === p || path.startsWith(`${p}/`))) return false;
  return req.method.toUpperCase() === "POST" || /text\/event-stream/i.test(req.headers.get("accept") ?? "");
}

/** What was asked for. The response's own type wins, so `/wiki/Node.js` served as HTML is a page. */
export function classifySurface(pathname: string, opts: { contentType?: string; accept?: string | null } = {}): Surface | "static" {
  const path = pathname.toLowerCase();
  if (path === "/robots.txt") return "robots_txt";
  if (/\/llms(?:-full)?\.txt$/.test(path)) return "llms_txt";
  if (path.startsWith("/.well-known/")) return "well_known";
  if (/\.xml(?:\.gz)?$/.test(path) && path.slice(path.lastIndexOf("/")).includes("sitemap")) return "sitemap";

  const byType = opts.contentType ? surfaceFromType(opts.contentType) : undefined;
  if (byType) return byType;

  const ext = getExtension(path);
  if (/^(?:rss|atom)$/.test(ext) || /\/(?:feed|rss|atom)(?:\.xml)?$/.test(path)) return "feed";
  if (ext === "pdf") return "pdf";
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (STATIC_EXTENSIONS.has(ext)) return "static";
  if (FILE_EXTENSIONS.has(ext)) return "file";
  if (opts.contentType || ext === "txt") return "other";
  if (ext === "json" || ext === "ndjson" || /^\/(?:api|graphql|trpc)(?:\/|$)/.test(path)) return "api";
  return prefersMarkdown(opts.accept) ? "markdown" : "html";
}

export interface HygieneDecision {
  track: boolean;
  dropReason?: string;
  /** Path without query, not yet redacted. */
  path: string;
  surface: Surface;
  outcome: Outcome;
  purpose: RequestInfo["purpose"];
  dest?: RequestInfo["dest"];
}

export interface HygieneOptions {
  beaconPrefix?: string;
  mcpPaths?: readonly string[];
  /** Keep JSON and file downloads even when nobody names an agent. */
  trackApi?: boolean;
  /** The request names an agent, in its User-Agent, a signature or a platform verdict. */
  identityClaimed?: boolean;
  status?: number | null;
  contentType?: string;
}

function readPurpose(headers: Headers): RequestInfo["purpose"] {
  const purpose = ["sec-purpose", "x-sec-purpose", "purpose", "x-moz"].map((name) => headers.get(name) ?? "").join(" ").toLowerCase();
  return purpose.includes("prerender") ? "prerender" : purpose.includes("prefetch") ? "prefetch" : "none";
}

/** Media type without parameters, or undefined when there is nothing usable. */
export function mediaType(contentType: string | null | undefined): string | undefined {
  const type = contentType?.split(";")[0]!.trim().toLowerCase();
  return type && type.length <= 100 && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : undefined;
}

export function evaluateHygiene(req: { method: string; url: string; headers: Headers }, opts: HygieneOptions = {}): HygieneDecision {
  const method = req.method.toUpperCase();
  const status = opts.status ?? null;
  const url = new URL(req.url);
  const path = canonicalizePath(url.pathname);
  const lower = path.toLowerCase();
  const purpose = readPurpose(req.headers);
  const rawDest = (req.headers.get("sec-fetch-dest") ?? "").toLowerCase();
  const dest: RequestInfo["dest"] = !rawDest
    ? undefined
    : rawDest === "document" || rawDest === "empty"
      ? rawDest
      : rawDest === "iframe" || rawDest === "frame"
        ? "iframe"
        : "other";
  const accept = req.headers.get("accept");
  const kind = isMcpRequest(req, path, opts.mcpPaths ?? ["/mcp"], opts.contentType) ? "mcp" : classifySurface(path, { contentType: opts.contentType, accept });
  // A missing image is answered with an HTML error page. It is still an image request.
  const isStatic = kind === "static" || (status !== null && status >= 400 && STATIC_EXTENSIONS.has(getExtension(lower)));
  const surface: Surface = kind === "static" ? "other" : kind;

  const outcome: Outcome =
    purpose !== "none"
      ? "speculative"
      : dest === "iframe"
        ? "embedded"
        : SECRET_FILE_RE.test(path) || ((status === null || status >= 400) && SCANNER_RE.test(path))
          ? "probe"
          : status !== null && status >= 400
            ? "error"
            : status !== null && status >= 300 && status !== 304
              ? "redirect"
              : surface === "html" || surface === "markdown" || surface === "pdf"
                ? "page"
                : "resource";

  const decide = (dropReason?: string): HygieneDecision => ({
    track: dropReason === undefined,
    ...(dropReason ? { dropReason } : {}),
    path,
    surface,
    outcome,
    purpose,
    ...(dest ? { dest } : {}),
  });

  // What the site serves for itself. Naming an agent does not make these interesting.
  const prefix = (opts.beaconPrefix ?? "/_a").toLowerCase();
  if (lower === prefix || lower.startsWith(`${prefix}/`)) return decide("sdk_route");
  if (FRAMEWORK_PREFIXES.some((p) => lower.startsWith(p))) return decide("framework_route");
  if (IGNORED_PATHS.has(lower)) return decide("health_check");
  if (method === "POST" ? surface !== "mcp" : method !== "GET" && method !== "HEAD") return decide("method");
  if (status !== null && status < 200) return decide("upgrade"); // WebSocket
  if (isStatic) return decide("static_file");
  if (opts.identityClaimed) return decide();

  if (method === "HEAD") return decide("head");
  if ((surface === "api" || surface === "file") && !opts.trackApi) return decide(surface);
  if (rawDest && !DOCUMENT_DESTS.has(rawDest)) return decide("subresource");
  if (dest === "empty" && surface !== "mcp" && !/text\/(?:html|markdown)/i.test(accept ?? "")) return decide("fetch_call");
  // Next.js sends its own prefetches and page data as separate requests for the same path.
  if (req.headers.get("next-router-prefetch")?.trim() || req.headers.get("rsc") === "1" || url.searchParams.has("_rsc")) {
    return decide("framework_data");
  }
  // Viewers read a PDF in pieces. Only the piece that starts at the beginning is the visit.
  if (/^bytes=(?!0-)/.test(req.headers.get("range") ?? "")) return decide("range_continuation");
  return decide();
}

/** True when a browser would show the answer as a page, so its response should carry a visit token. */
export function isDocumentRequest(method: string, headers: Headers): boolean {
  if (method.toUpperCase() !== "GET") return false;
  const dest = headers.get("sec-fetch-dest")?.toLowerCase();
  return dest ? dest === "document" || dest === "iframe" || dest === "frame" : /text\/html/i.test(headers.get("accept") ?? "");
}
