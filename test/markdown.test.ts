/** Markdown for agents. */

import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { htmlToAgentMarkdown, negotiateMarkdownResponse, type MarkdownNegotiationOptions } from "../src/markdown";

const md = (html: string) => htmlToAgentMarkdown(html).markdown;

describe("code arrives as it was written", () => {
  it("keeps escaped tags, indentation, blank lines and the language", () => {
    const code = 'function App() {\n  return <div className="a">\n    {items.map((x) => <Row key={x} />)}\n  </div>;\n}\n\n\n// 1 < 2 && "q" &amp;';
    const escaped = code.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    expect(md(`<main><h1>Use</h1><pre><code class="hljs language-tsx">${escaped}</code></pre><p>End</p></main>`)).toBe(`# Use\n\n\`\`\`tsx\n${code}\n\`\`\`\n\nEnd`);
  });
  it("keeps highlighted code: spans, line breaks and one element per line", () => {
    expect(md('<pre class="shiki"><code><span class="line"><span>npm</span> i</span>\n<span class="line">npm test</span></code></pre>')).toBe("```\nnpm i\nnpm test\n```");
    expect(md("<pre>a<br>b</pre>")).toBe("```\na\nb\n```");
    expect(md('<pre data-language="js"><code><div class="l">a</div><div class="l">b</div></code></pre>')).toBe("```js\na\nb\n```");
  });
  it("handles inline code, and code with backticks", () => {
    expect(md("<p>Use <code>&lt;div&gt;</code> or <code>`x`</code>.</p>")).toBe("Use `<div>` or `` `x` ``.");
    expect(md("<pre>```\nx\n```</pre>")).toBe("````\n```\nx\n```\n````");
  });
  it("keeps code inside lists and quotes at its place", () => {
    expect(md("<ol><li>Run<pre>a\n  b</pre></li><li>Stop</li></ol>")).toBe("1. Run\n\n   ```\n   a\n     b\n   ```\n2. Stop");
    expect(md("<blockquote><p>Q</p><pre>a\nb</pre></blockquote>")).toBe("> Q\n>\n> ```\n> a\n> b\n> ```");
  });
  it("decodes every entity once", () => {
    expect(md("<p>&amp;lt;b&amp;gt; &#x41;&#66; &copy; &unknown; &#0;&#xD800;&#x110000; AT&T a < b</p>")).toBe("&lt;b&gt; AB © &unknown;  AT&T a < b".replace("  ", " "));
  });
});

describe("structure", () => {
  it("tables stay tables", () => {
    const table = "<table><caption>Prices</caption><thead><tr><th>Plan<th>Price</thead><tbody><tr><td>Pro</td><td>$49 | mo</td></tr><tr><td>Free<td><b>$0</b></table>";
    expect(md(table)).toBe("Prices\n\n| Plan | Price |\n| --- | --- |\n| Pro | $49 \\| mo |\n| Free | **$0** |");
  });
  it("cells that span rows keep their meaning", () => {
    expect(md('<table><tr><th>A<th>B<th>C<tr><td rowspan="2">x<td>1<td>2<tr><td>3<td>4</table>')).toBe("| A | B | C |\n| --- | --- | --- |\n| x | 1 | 2 |\n| x | 3 | 4 |");
    expect(md('<table><tr><th colspan="2">AB<th>C<tr><td>1<td>2<td>3</table>')).toBe("| AB | | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |");
  });
  it("layout tables become text", () => {
    expect(md("<table><tr><td><p>Hello</p><table><tr><td>a<td>b</table></td></tr></table>")).toBe("Hello a b");
  });
  it("lists may leave out their end tags and may be nested", () => {
    expect(md("<ul><li>a<li>b<ul><li>c<li>d</ul><li>e</ul>")).toBe("- a\n- b\n  - c\n  - d\n- e");
    expect(md('<ol start="3"><li>a</li><li><p>b</p><p>c</p></li></ol>')).toBe("3. a\n4. b\n\n   c");
  });
  it("links, images, emphasis and headings", () => {
    expect(md('<h2>Title<a href="#title">#</a></h2><p>See <a href="/a?x=1&amp;y=2">the <b>docs</b></a>, <a name="x"></a><a href="/p (1)">p</a>.<br>Next <em>line</em></p>')).toBe(
      "## Title\n\nSee [the **docs**](/a?x=1&y=2), [p](</p%20(1)>).\nNext *line*",
    );
    expect(md('<a href="/card"><h3>Card</h3><p>Text</p></a><img src="/i.png" alt="A cat"><img src="/deco.png" alt="">')).toBe("[Card Text](/card)\n\n![A cat](/i.png)");
  });
  it("takes the page's own content and leaves out the rest", () => {
    const page = (inner: string) => `<html><head><title>T &amp; Co</title><style>p{}</style></head><body><header>Menu</header><nav>Nav</nav>${inner}<footer>Foot</footer><script>if (a < b) "</div>"</script></body></html>`;
    expect(md(page("<main><header><p>Intro</p></header><aside>Note!</aside></main>"))).toBe("# T & Co\n\nIntro\n\nNote!");
    expect(md(page("<h1>Real</h1><p>Text</p><aside>Ads</aside><svg><title>icon</title></svg><span aria-hidden=true>x</span>"))).toBe("# Real\n\nText");
    expect(md(page("<article>One</article><article>Two</article>"))).toBe("# T & Co\n\nOne\n\nTwo");
  });
  it("broken pages lose as little as they do in a browser", () => {
    expect(md('<p>a</p></b></li><p>b<a title="it"s" href="/x">c</a>')).toBe("a\n\nb[c](/x)");
    expect(md("<p>text<a href='x")).toBe("text");
    expect(md("<nav>never closed<p>text")).toBe("never closed\n\ntext");
    for (const tag of ["script", "style", "iframe"]) {
      expect(md(`<p>Keep</p><${tag}>SECRET_LEAK`), tag).toBe("Keep");
    }
    expect(md("<h1>Heading</h1><p>Keep</p><title>SECRET_LEAK")).toBe("# Heading\n\nKeep");
    expect(md("")).toBe("");
  });
});

describe("time and size stay in proportion", () => {
  const N = 40_000;
  const hostile: Record<string, string> = {
    "unclosed <li>": "<ul>" + "<li>x".repeat(N),
    "unclosed <a>": '<a href="/x">x'.repeat(N),
    "nested <b>": "<b>".repeat(N) + "x",
    "nested <ul>": "<ul><li>".repeat(N) + "x",
    "nested tables": "<table><tr><td>".repeat(N) + "x",
    "nested quotes": "<blockquote>a\n".repeat(N),
    "spaces in tags": "<b> </b>".repeat(N) + "x",
    "spaces in <pre>": `<pre>${" ".repeat(N * 8)}x</pre>`,
    "many <pre>": "<pre>x</pre>".repeat(N),
    "open brackets": "<".repeat(N * 5),
    "open comments": "<!-- ".repeat(N),
    "open quotes": '<a href="'.repeat(N),
    "open <main>": "<main ".repeat(N),
    "closing tags": "</li></b></td>".repeat(N),
    "raw text": "<script>".repeat(N),
    "rowspans": "<table><tr>" + '<td rowspan="1000">0123456789'.repeat(N / 10) + "<tr>".repeat(N / 10),
    "colspans": "<table>" + '<tr><td colspan="99999999">x'.repeat(N / 4),
    "ampersands": "&".repeat(N * 5) + "&#x".repeat(N),
    "spaces inside a comment": `<!--${" ".repeat(N * 8)}x`,
    "spaces between words": `<p>a${" ".repeat(N * 8)}b`,
    "lines of spaces": `<pre>${"        \n".repeat(N)}x</pre>`,
    "code in nested numbered lists": '<ol start="999999999"><li>'.repeat(20) + `<pre>${"x\n".repeat(N)}</pre>`,
  };
  it.each(Object.keys(hostile))("%s", (name) => {
    const start = performance.now();
    const out = md(hostile[name]!);
    expect(performance.now() - start).toBeLessThan(3000); // Quadratic work on these would take minutes.
    expect(out.length).toBeLessThan(hostile[name]!.length * 8 + 1_000_000);
  });

  it("time grows with the length of a page, not with its square", () => {
    const cost = (n: number) => {
      const page = `<main><h1>x</h1><!-- ${" ".repeat(n)} --><p>a${" ".repeat(n)}\n${"&nbsp;".repeat(n / 10)}b</main>`;
      return Math.min(...Array.from({ length: 3 }, () => { const t = performance.now(); md(page); return performance.now() - t; }));
    };
    cost(50_000);
    expect(cost(400_000)).toBeLessThan(200); // One such page took over a second.
  });

  it("random tag soup never throws", () => {
    const parts = ["<table>", "<tr>", "<td rowspan=3>", "</table>", "<li>", "<ul>", "</ul>", "<ol>", "<pre>", "</pre>", "<code>", "</code>", "<a href=/x>", "</a>", "<b>", "</b>", "<h2>", "</h2>", "<main>", "</main>", "<blockquote>", "</blockquote>", "text ", "\n", "&lt;", "\0", "<!--", "-->", "<script>", "</script>", "<", ">", '"', "é"];
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 20_000; i++) {
      const html = Array.from({ length: 1 + Math.floor(random() * 25) }, () => parts[Math.floor(random() * parts.length)]).join("");
      expect(md(html), JSON.stringify(html)).not.toMatch(/\0/);
    }
  });
});

describe("the response", () => {
  const HTML = "<main><h1>Prices</h1></main>";
  const CLAUDE_CODE = "text/markdown, text/html, */*";
  const ask = (accept: string, res: () => Response, opts?: MarkdownNegotiationOptions, headers: Record<string, string> = {}) =>
    negotiateMarkdownResponse(new Request("https://shop.example/pricing", { headers: { accept, ...headers } }), async () => res(), opts);
  const page = (body: BodyInit = HTML, headers: Record<string, string> = {}) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });

  it("Claude Code gets Markdown, and no header still describes the HTML", async () => {
    const { response, variant } = await ask(CLAUDE_CODE, () => page(HTML, { "content-encoding": "gzip", "content-length": "28", "content-md5": "x", "accept-ranges": "bytes", etag: '"v1"', vary: "Cookie" }));
    expect(variant).toBe("markdown");
    expect(await response.text()).toBe("# Prices");
    for (const name of ["content-encoding", "content-length", "content-md5", "accept-ranges"]) expect(response.headers.has(name), name).toBe(false);
    expect(Object.fromEntries(response.headers)).toMatchObject({ "content-type": "text/markdown; charset=utf-8", etag: 'W/"v1-md"', vary: "Cookie, Accept", "x-markdown-tokens": "2" });
  });

  it("reads pages that really are compressed", async () => {
    const zipped = () => page(gzipSync(HTML), { "content-encoding": "gzip" });
    expect(await (await ask(CLAUDE_CODE, zipped)).response.text()).toBe("# Prices");
  });

  it("passes on what it cannot read, byte for byte", async () => {
    const brotli = Buffer.from([0x8b, 0x05, 0x80, 0xff, 0xfe, 0x03]);
    const a = await ask(CLAUDE_CODE, () => page(brotli, { "content-encoding": "br" }));
    expect(a.variant).toBe("html");
    expect(a.response.headers.get("content-encoding")).toBe("br");
    expect(Buffer.from(await a.response.arrayBuffer())).toEqual(brotli);
    const big = "x".repeat(300_000);
    for (const body of [() => page(big), () => page(gzipSync(big), { "content-encoding": "gzip" })]) {
      const b = await ask(CLAUDE_CODE, body, { maxHtmlBytes: 100_000 });
      expect(b.variant).toBe("html");
      expect((await b.response.arrayBuffer()).byteLength).toBe((await body().arrayBuffer()).byteLength);
    }
  });

  it("answers 304 to an agent that has the current version", async () => {
    const { response } = await ask(CLAUDE_CODE, () => page(HTML, { etag: '"v1"' }), {}, { "if-none-match": 'W/"v1-md"' });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('W/"v1-md"');
  });

  it("people keep getting HTML, with a truthful pointer to the Markdown", async () => {
    const browser = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
    const { response, variant } = await ask(browser, () => page());
    expect(variant).toBe("html");
    expect(response.headers.get("link")).toBe('</pricing>; rel="alternate"; type="text/markdown"');
    expect(response.headers.get("vary")).toBe("Accept");
    expect((await ask(browser, () => page(), { alternateLink: (p) => `${p}.md` })).response.headers.get("link")).toContain("</pricing.md>");
    expect((await ask(browser, () => page(), { alternateLink: false })).response.headers.has("link")).toBe(false);
  });

  it("errors, redirects and other types pass through untouched", async () => {
    for (const res of [new Response(HTML, { status: 404, headers: { "content-type": "text/html" } }), Response.redirect("https://shop.example/x"), Response.json({})]) {
      expect((await ask(CLAUDE_CODE, () => res)).response).toBe(res);
    }
  });

  it("a page that would become much longer as Markdown stays HTML", async () => {
    const bomb = `<main>${'<ol start="999999999"><li>'.repeat(20)}${"<p>x".repeat(20_000)}</main>`;
    const { response, variant } = await ask(CLAUDE_CODE, () => page(bomb));
    expect((await response.text()).length).toBeLessThanOrEqual(bomb.length * 2);
    if (variant === "html") expect(response.headers.get("content-type")).toMatch(/^text\/html/);
  });

  it("a mistake in the options costs nobody the page", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const boom = () => { throw new Error("a mistake"); };
    for (const opts of [{ prebuiltResolver: boom }, { prebuiltResolver: async () => boom() }, { alternateLink: boom }] as MarkdownNegotiationOptions[]) {
      for (const accept of [CLAUDE_CODE, "text/html"]) {
        const { response } = await ask(accept, () => page(), opts);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("Prices");
      }
    }
    vi.restoreAllMocks();
  });

  it("does not render the page when Markdown is ready", async () => {
    const render = vi.fn(async () => page());
    const { response } = await negotiateMarkdownResponse(new Request("https://shop.example/pricing", { headers: { accept: CLAUDE_CODE } }), render, { prebuiltResolver: () => "# Ready", cdnVaryUnsafe: true });
    expect(render).not.toHaveBeenCalled();
    expect(await response.text()).toBe("# Ready");
    expect(response.headers.get("cache-control")).toBe("private");
  });
});
