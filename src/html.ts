/**
 * HTML to Markdown for programs that read pages.
 *
 * One pass over the tags, so the time grows with the size of the page and not with how broken it is.
 * Text is decoded once and never read as HTML again: `&lt;div&gt;` in a code sample stays `<div>`.
 */

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", deg: "°", middot: "·", bull: "•", times: "×", divide: "÷", plusmn: "±", ne: "≠", le: "≤", ge: "≥",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", check: "✓", euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶", frac12: "½", frac14: "¼",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è", ecirc: "ê", agrave: "à", aacute: "á", acirc: "â",
  ccedil: "ç", ntilde: "ñ", oacute: "ó", iacute: "í", uacute: "ú", aring: "å", oslash: "ø", aelig: "æ", shy: "", zwnj: "", zwj: "", ensp: " ", emsp: " ", thinsp: " ",
  lbrace: "{", rbrace: "}", lbrack: "[", rbrack: "]", lpar: "(", rpar: ")", grave: "`", vert: "|", bsol: "\\", sol: "/", num: "#", ast: "*", lowbar: "_", NewLine: "\n", Tab: "\t",
};
const NAMES = new Map(Object.entries(ENTITIES));

/** Each entity once: `&amp;lt;` is the text `&lt;`. */
function decode(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z][a-z0-9]{1,15}));/gi, (all, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMES.get(name) ?? all;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

interface Token {
  /** Empty for text. */
  name: string;
  close: boolean;
  start: number;
  end: number;
  /** For an opening tag: the token that closes it. */
  match?: number;
}

/** Everything up to the closing tag is text, whatever it looks like. */
const RAW = new Set(["script", "style", "title", "textarea", "iframe", "noembed", "xmp"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** Index after the tag's `>`, or -1. A `>` inside a quoted value does not count. */
function tagEnd(html: string, from: number): number {
  let quote = 0;
  let afterEquals = false;
  for (let i = from; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 62) return i + 1;
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    if (afterEquals && (c === 34 || c === 39)) quote = c;
    afterEquals = c === 61;
  }
  return -1;
}

function tokenize(html: string): Token[] {
  const tokens: Token[] = [];
  const open = new Map<string, number[]>();
  const nameRe = /<(\/?)([a-z][a-z0-9:-]*)/iy;
  let i = 0;
  let textStart = 0;
  let cutOff = html.length;
  const text = (end: number) => {
    if (end > textStart) tokens.push({ name: "", close: false, start: textStart, end });
  };
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    nameRe.lastIndex = lt;
    const m = nameRe.exec(html);
    let end: number;
    if (m) {
      end = tagEnd(html, nameRe.lastIndex);
      if (end === -1) {
        cutOff = lt; // The page ends in the middle of a tag.
        break;
      }
      text(lt);
      const name = m[2]!.toLowerCase();
      const close = m[1] === "/";
      const at = tokens.push({ name, close, start: lt, end }) - 1;
      if (close) {
        const start = open.get(name)?.pop();
        if (start !== undefined) tokens[start]!.match = at;
      } else if (!VOID.has(name)) {
        if (!open.has(name)) open.set(name, []);
        open.get(name)!.push(at);
        if (RAW.has(name)) {
          const closing = new RegExp(`</${name}`, "gi");
          closing.lastIndex = end;
          const stop = closing.exec(html)?.index ?? html.length;
          textStart = end;
          text(stop);
          end = stop;
        }
      }
    } else if (html.startsWith("<!--", lt)) {
      const stop = html.indexOf("-->", lt + 4);
      text(lt);
      end = stop === -1 ? html.length : stop + 3;
    } else if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const stop = html.indexOf(">", lt);
      text(lt);
      end = stop === -1 ? html.length : stop + 1;
    } else {
      i = lt + 1; // A plain `<`, as in `a < b`.
      continue;
    }
    i = textStart = end;
  }
  text(cutOff);
  return tokens;
}

function attribute(html: string, token: Token, name: string): string | undefined {
  const tag = html.slice(token.start, Math.min(token.end, token.start + 4096));
  const m = new RegExp(`[\\s"'/]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? "").trim() : undefined;
}

interface Frame {
  name: string;
  /** Index of the opening tag. */
  at: number;
  text: string;
  /** Rows of a table. */
  rows?: Cell[][];
  /** Next number of an ordered list; 0 for other lists. */
  next?: number;
}
interface Cell {
  text: string;
  cols: number;
  rows: number;
}

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed", "video", "audio", "nav", "footer", "title", "head", "dialog"]);
const BLOCKS = new Set("p div section article main header aside figure figcaption address details summary dl dt dd form fieldset legend hgroup center".split(" "));
const CAPTURED = new Set("h1 h2 h3 h4 h5 h6 a strong b em i code pre blockquote ul ol li table tr td th".split(" "));
/** Elements whose end tag may be left out, and the elements that such an implied end cannot cross. */
const IMPLIED_END: Record<string, { ends: Set<string>; within: Set<string> }> = {
  li: { ends: new Set(["li"]), within: new Set(["ul", "ol"]) },
  tr: { ends: new Set(["tr"]), within: new Set(["table"]) },
  td: { ends: new Set(["td", "th"]), within: new Set(["tr", "table"]) },
  th: { ends: new Set(["td", "th"]), within: new Set(["tr", "table"]) },
  a: { ends: new Set(["a"]), within: new Set() },
};
/** Deeper elements still give their text, without formatting. Keeps hostile pages cheap. */
const MAX_DEPTH = 48;
/** Lists and quotes nested deeper than this are not indented any further, or a small page could give a huge reply. */
const MAX_INDENTS = 8;
/** What Markdown allows for the number of a list item: nine digits. */
const MAX_NUMBER = 999_999_999;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Lines without spaces at the end, and at most one blank line in a row. */
function tidy(text: string): string {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    let line = raw.trimEnd().replace(/(\S) {2,}/g, "$1 ");
    if (line[0] === " " && line[1] !== " ") line = line.slice(1);
    if (line || out[out.length - 1]) out.push(line);
  }
  return out.join("\n").trim();
}
const count = (v: string | undefined, max: number) => Math.min(max, Math.max(1, Math.floor(Number(v)) || 1));

/** A fence longer than any run of backticks inside. */
function fence(code: string, min: number): string {
  let longest = 0;
  for (const [run] of code.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(min, longest + 1));
}

function inlineCode(code: string): string {
  const line = oneLine(code);
  const f = fence(line, 1);
  return f.length > 1 ? `${f} ${line} ${f}` : f + line + f;
}

function renderTable(rows: Cell[][]): string {
  const lines: string[][] = [];
  /** Cells that reach down into later rows. */
  const reaching: Array<{ text: string; left: number } | undefined> = [];
  let columns = 0;
  /** Most cells that are filled in from above, or a small page could ask for a huge table. */
  let repeats = 2000;
  for (const row of rows) {
    const line: string[] = [];
    const fromAbove = () => {
      for (let above = reaching[line.length]; above && above.left > 0 && repeats > 0; above = reaching[line.length]) {
        above.left--;
        repeats--;
        line.push(above.text);
      }
    };
    for (const cell of row) {
      fromAbove();
      // Long text is not repeated, or one cell could fill the whole reply.
      if (cell.rows > 1) reaching[line.length] = { text: cell.text.length <= 100 ? cell.text : "", left: cell.rows - 1 };
      line.push(cell.text);
      for (let i = 1; i < cell.cols; i++) line.push("");
    }
    fromAbove();
    if (line.some(Boolean)) lines.push(line);
    columns = Math.max(columns, line.length);
  }
  if (columns < 2) return lines.map(([text]) => text).join("\n\n");
  const print = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const [head = [], ...body] = lines;
  const wide = [...head, ...Array<string>(columns - head.length).fill("")];
  return [print(wide), print(wide.map(() => "---")), ...body.map(print)].join("\n");
}

/** Where the page's own content is: `<main>`, a single `<article>`, or the whole body. */
function contentRange(tokens: Token[]): { from: number; to: number; semantic: boolean } {
  const pick = (name: string) => tokens.findIndex((t) => t.name === name && !t.close && t.match !== undefined);
  let at = pick("main");
  if (at === -1 && tokens.filter((t) => t.name === "article" && !t.close).length === 1) at = pick("article");
  if (at !== -1) return { from: at + 1, to: tokens[at]!.match!, semantic: true };
  at = pick("body");
  return at === -1 ? { from: 0, to: tokens.length, semantic: false } : { from: at + 1, to: tokens[at]!.match!, semantic: false };
}

export function htmlToMarkdown(input: string): string {
  const html = input.replace(/\0/g, "");
  const tokens = tokenize(html);
  const { from, to, semantic } = contentRange(tokens);
  /** Code blocks wait here, so that nothing below changes their spaces and blank lines. */
  const blocks: string[] = [];
  const stack: Frame[] = [{ name: "", at: -1, text: "" }];
  let pre = 0;
  let hasHeading = false;
  const top = () => stack[stack.length - 1]!;
  const isDeep = (name: string) => stack.filter((f) => f.name === name).length >= MAX_INDENTS;

  function finish(): void {
    const { name, at, text, rows = [], next = 0 } = stack.pop()!;
    const token = tokens[at]!;
    const parent = top();
    const add = (s: string) => void (parent.text += s);
    const isBlock = text.includes("\n\n") || text.includes("\0");
    // Where only one line fits, a code block becomes inline code.
    const line = oneLine(text.includes("\0") ? text.replace(/\0(\d+)\0/g, (_, n: string) => ` ${inlineCode(blocks[Number(n)]!.replace(/^`+.*\n|\n`+$/g, ""))} `) : text);
    switch (name) {
      case "a": {
        const href = attribute(html, token, "href");
        if (!href || pre || /^(?:javascript|data):/i.test(href)) return add(text);
        if (href[0] === "#") return /^[#¶§]?$/.test(line) ? undefined : add(text); // "#" next to headings
        const label = line.replace(/(^| )#{1,6} /g, "$1") || attribute(html, token, "aria-label");
        if (!label) return;
        const target = /[\s()<>]/.test(href) ? `<${href.replace(/[\s<>]/g, encodeURIComponent)}>` : href;
        // A link around whole blocks (a card) stays a block of its own.
        return add(isBlock ? `\n\n[${label}](${target})\n\n` : `${/^\s/.test(text) ? " " : ""}[${label}](${target})${/\s$/.test(text) ? " " : ""}`);
      }
      case "strong":
      case "b":
      case "em":
      case "i": {
        if (pre || !line || isBlock) return add(text);
        const mark = name === "strong" || name === "b" ? "**" : "*";
        return add(`${/^\s/.test(text) ? " " : ""}${mark}${line}${mark}${/\s$/.test(text) ? " " : ""}`);
      }
      case "code": {
        return add(pre || !line ? text : inlineCode(line));
      }
      case "pre": {
        pre--;
        const code = text.replace(/\r\n?/g, "\n").replace(/^\n/, "").trimEnd();
        if (!code || pre > 0) return add(code);
        const inner = tokens[at + 1];
        const lang = [token, inner?.name === "code" ? inner : undefined].map((t) => t && (attribute(html, t, "data-lang(?:uage)?") ?? /(?:^|\s)lang(?:uage)?-([\w+#.-]+)/.exec(attribute(html, t, "class") ?? "")?.[1])).find(Boolean);
        const f = fence(code, 3);
        blocks.push(`${f}${lang && /^[\w+#.-]{1,30}$/.test(lang) ? lang : ""}\n${code}\n${f}`);
        return add(`\n\n\0${blocks.length - 1}\0\n\n`);
      }
      case "blockquote": {
        const body = tidy(text);
        const quote = isDeep("blockquote") ? body : body.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
        return add(body ? `\n\n${quote}\n\n` : "");
      }
      case "ul":
      case "ol":
        return add(parent.name === "li" ? `\n${tidy(text)}\n` : `\n\n${tidy(text)}\n\n`);
      case "li": {
        const body = tidy(text);
        if (!body) return;
        const marker = next > 0 ? `${next}. ` : "- ";
        return add(`\n${marker}${isDeep("li") ? body : body.replace(/\n(?!\n)/g, `\n${" ".repeat(marker.length)}`)}`);
      }
      case "td":
      case "th": {
        const flat = line.replace(/\|/g, "\\|");
        const row = parent.rows?.[parent.rows.length - 1];
        if (parent.name !== "tr" || !row) return add(` ${flat} `);
        return void row.push({ text: flat, cols: count(attribute(html, token, "colspan"), 20), rows: count(attribute(html, token, "rowspan"), 1000) });
      }
      case "tr":
        if (parent.name !== "table") return add(` ${rows.flat().map((c) => c.text).join(" ")} `);
        if (line) parent.text += line;
        return void parent.rows!.push(...rows);
      case "table": {
        // A table inside a cell is almost always layout, and Markdown has no such thing.
        const nested = stack.some((f) => f.name === "td" || f.name === "th");
        if (nested) return add(` ${rows.flat().map((c) => c.text.replace(/\\\|/g, "|")).join(" ")} `);
        return add(`\n\n${line ? `${line}\n\n` : ""}${renderTable(rows)}\n\n`);
      }
      default: {
        // Headings.
        const level = Number(name[1]);
        if (!line) return;
        if (level === 1) hasHeading = true;
        return add(`\n\n${"#".repeat(level)} ${line}\n\n`);
      }
    }
  }

  for (let i = from; i < to; i++) {
    const t = tokens[i]!;
    if (!t.name) {
      const text = decode(html.slice(t.start, t.end));
      top().text += pre ? text : text.replace(/\s+/g, " ");
      continue;
    }
    if (t.close) {
      // Close whatever was left open inside. A closing tag without its opening tag is ignored.
      let depth = stack.length - 1;
      while (depth > 0 && stack[depth]!.name !== t.name) depth--;
      if (depth > 0 && CAPTURED.has(t.name)) {
        while (stack.length > depth) finish();
      } else if (pre) {
        if (t.name === "div" && !top().text.endsWith("\n")) top().text += "\n"; // Highlighters that use one div per line.
      } else if (BLOCKS.has(t.name)) top().text += "\n\n";
      continue;
    }
    const drop = SKIP.has(t.name) || (!semantic && (t.name === "header" || t.name === "aside")) || /\saria-hidden\s*=\s*["']?true/i.test(html.slice(t.start, Math.min(t.end, t.start + 2048)));
    if (drop && t.match !== undefined) {
      i = Math.min(t.match, to);
      continue;
    }
    if (drop && RAW.has(t.name) && t.match === undefined) break;
    if (t.name === "br") top().text += "\n";
    else if (t.name === "hr") top().text += "\n\n---\n\n";
    else if (t.name === "img") {
      const alt = oneLine(attribute(html, t, "alt") ?? "");
      const src = attribute(html, t, "src") ?? "";
      if (alt) top().text += src && !/^data:/i.test(src) && !/[\s()]/.test(src) ? `![${alt}](${src})` : alt;
    } else if (CAPTURED.has(t.name)) {
      const implied = IMPLIED_END[t.name];
      if (implied) {
        let depth = stack.length - 1;
        while (depth > 0 && !implied.ends.has(stack[depth]!.name) && !implied.within.has(stack[depth]!.name)) depth--;
        if (depth > 0 && implied.ends.has(stack[depth]!.name)) while (stack.length > depth) finish();
      }
      if (stack.length >= MAX_DEPTH || html[t.end - 2] === "/") continue; // `<a id="x"/>` marks a place and has no text.
      const parent = top();
      const frame: Frame = { name: t.name, at: i, text: "" };
      if (t.name === "pre") pre++;
      if (t.name === "table") frame.rows = [];
      if (t.name === "tr") frame.rows = [[]];
      if (t.name === "ol") frame.next = count(attribute(html, t, "start"), MAX_NUMBER);
      if (t.name === "li" && parent.name === "ol") {
        frame.next = parent.next!;
        if (parent.next! < MAX_NUMBER) parent.next!++;
      }
      stack.push(frame);
    } else if (!pre && BLOCKS.has(t.name)) top().text += "\n\n";
  }
  while (stack.length > 1) finish();

  let md = tidy(stack[0]!.text);
  if (!hasHeading) {
    const title = tokens.findIndex((t) => t.name === "title" && !t.close);
    const text = title === -1 || tokens[title + 1]?.name !== "" ? "" : oneLine(decode(html.slice(tokens[title + 1]!.start, tokens[title + 1]!.end)));
    if (text) md = `# ${text}\n\n${md}`.trim();
  }
  // Put code blocks back, each line with the indentation or quote mark of its place.
  /** Most characters that this may add. Beyond that, code stands without its indentation. */
  let budget = html.length + 65_536;
  return md.replace(/^(.*?)\0(\d+)\0/gm, (_, before: string, n: string) => {
    const block = blocks[Number(n)]!;
    const prefix = before.replace(/[^\s>]/g, " ");
    budget -= prefix.length * (block.split("\n").length - 1);
    return before + (budget < 0 ? block : block.replace(/\n(?=[^\n])/g, `\n${prefix}`));
  });
}
