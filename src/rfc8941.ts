/**
 * Minimal, strict RFC 8941 Structured Field Values parser for HTTP Message Signatures (RFC 9421)
 * and Web Bot Auth (`draft-ietf-webbotauth-httpsig-protocol-01`).
 *
 * Supports:
 * - Dictionaries (`Signature-Input`, `Signature`, dictionary-form `Signature-Agent: g="https://agent.bot.goog"`)
 * - Inner lists with component parameters (`("signature-agent";key="g" "@authority")`)
 * - Bare items (legacy string-form `Signature-Agent: "https://chatgpt.com"`)
 * - Strings, Tokens, Integers, Booleans, and Byte Sequences (`:base64:`)
 */

export type SfBareItem =
  | { type: "string"; value: string }
  | { type: "token"; value: string }
  | { type: "integer"; value: number }
  | { type: "decimal"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "binary"; value: Uint8Array; rawBase64: string };

export type SfParams = Map<string, SfBareItem>;

export interface SfItem {
  kind: "item";
  item: SfBareItem;
  params: SfParams;
  /** Exact raw slice as it appeared in the header (used for `@signature-params` canonicalization). */
  raw: string;
}

export interface SfInnerList {
  kind: "inner_list";
  items: SfItem[];
  params: SfParams;
  raw: string;
}

export type SfMember = SfItem | SfInnerList;

class Parser {
  pos = 0;
  constructor(readonly input: string) {}

  get len(): number {
    return this.input.length;
  }

  peek(): string {
    return this.input[this.pos] ?? "";
  }

  skipSp(): void {
    while (this.pos < this.len && this.input[this.pos] === " ") this.pos++;
  }

  skipOws(): void {
    while (this.pos < this.len && (this.input[this.pos] === " " || this.input[this.pos] === "\t")) {
      this.pos++;
    }
  }

  parseKey(): string | null {
    const start = this.pos;
    if (this.pos >= this.len) return null;
    const first = this.input[this.pos]!;
    if (!((first >= "a" && first <= "z") || first === "*")) return null;
    this.pos++;
    while (this.pos < this.len) {
      const ch = this.input[this.pos]!;
      if (
        (ch >= "a" && ch <= "z") ||
        (ch >= "0" && ch <= "9") ||
        ch === "_" ||
        ch === "-" ||
        ch === "." ||
        ch === "*"
      ) {
        this.pos++;
      } else {
        break;
      }
    }
    return this.input.slice(start, this.pos);
  }

  parseString(): SfBareItem | null {
    if (this.peek() !== '"') return null;
    this.pos++;
    let out = "";
    while (this.pos < this.len) {
      const ch = this.input[this.pos]!;
      if (ch === "\\") {
        this.pos++;
        if (this.pos >= this.len) return null;
        const next = this.input[this.pos]!;
        if (next !== '"' && next !== "\\") return null;
        out += next;
        this.pos++;
      } else if (ch === '"') {
        this.pos++;
        return { type: "string", value: out };
      } else {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) return null;
        out += ch;
        this.pos++;
      }
    }
    return null;
  }

  parseBinary(): SfBareItem | null {
    if (this.peek() !== ":") return null;
    this.pos++;
    const start = this.pos;
    while (this.pos < this.len && this.input[this.pos] !== ":") {
      const ch = this.input[this.pos]!;
      if (!/[A-Za-z0-9+/=]/.test(ch)) return null;
      this.pos++;
    }
    if (this.peek() !== ":") return null;
    const rawBase64 = this.input.slice(start, this.pos);
    this.pos++;
    const bytes = decodeBase64(rawBase64);
    if (!bytes) return null;
    return { type: "binary", value: bytes, rawBase64 };
  }

  parseBoolean(): SfBareItem | null {
    if (this.peek() !== "?") return null;
    this.pos++;
    const ch = this.peek();
    if (ch === "1") {
      this.pos++;
      return { type: "boolean", value: true };
    }
    if (ch === "0") {
      this.pos++;
      return { type: "boolean", value: false };
    }
    return null;
  }

  parseNumber(): SfBareItem | null {
    const start = this.pos;
    let isDecimal = false;
    if (this.peek() === "-") this.pos++;
    const digitStart = this.pos;
    while (this.pos < this.len && this.input[this.pos]! >= "0" && this.input[this.pos]! <= "9") {
      this.pos++;
    }
    const intDigits = this.pos - digitStart;
    if (intDigits === 0) return null;
    if (this.peek() === ".") {
      if (intDigits > 12) return null;
      isDecimal = true;
      this.pos++;
      const fracStart = this.pos;
      while (this.pos < this.len && this.input[this.pos]! >= "0" && this.input[this.pos]! <= "9") {
        this.pos++;
      }
      const fracDigits = this.pos - fracStart;
      if (fracDigits === 0 || fracDigits > 3) return null;
    } else if (intDigits > 15) {
      return null; // RFC 8941 section 3.3.1
    }
    const raw = this.input.slice(start, this.pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    return isDecimal ? { type: "decimal", value: num } : { type: "integer", value: num };
  }

  parseToken(): SfBareItem | null {
    const start = this.pos;
    if (this.pos >= this.len) return null;
    const first = this.input[this.pos]!;
    if (!/[A-Za-z*]/.test(first)) return null;
    this.pos++;
    while (this.pos < this.len && /^[!#$%&'*+\-.^_`|~0-9A-Za-z:/]$/.test(this.input[this.pos]!)) {
      this.pos++;
    }
    return { type: "token", value: this.input.slice(start, this.pos) };
  }

  parseBareItem(): SfBareItem | null {
    const ch = this.peek();
    if (!ch) return null;
    if (ch === '"') return this.parseString();
    if (ch === ":") return this.parseBinary();
    if (ch === "?") return this.parseBoolean();
    if (ch === "-" || (ch >= "0" && ch <= "9")) return this.parseNumber();
    if (/[A-Za-z*]/.test(ch)) return this.parseToken();
    return null;
  }

  parseParameters(): SfParams | null {
    const params: SfParams = new Map();
    while (this.peek() === ";") {
      this.pos++;
      this.skipSp();
      const key = this.parseKey();
      if (!key) return null;
      if (this.peek() === "=") {
        this.pos++;
        const val = this.parseBareItem();
        if (!val) return null;
        params.set(key, val);
      } else {
        params.set(key, { type: "boolean", value: true });
      }
    }
    return params;
  }

  parseItem(): SfItem | null {
    const start = this.pos;
    const item = this.parseBareItem();
    if (!item) return null;
    const params = this.parseParameters();
    if (!params) return null;
    return { kind: "item", item, params, raw: this.input.slice(start, this.pos) };
  }

  parseInnerList(): SfInnerList | null {
    const start = this.pos;
    if (this.peek() !== "(") return null;
    this.pos++;
    const items: SfItem[] = [];
    while (this.pos < this.len) {
      this.skipSp();
      if (this.peek() === ")") {
        this.pos++;
        const params = this.parseParameters();
        if (!params) return null;
        return { kind: "inner_list", items, params, raw: this.input.slice(start, this.pos) };
      }
      const item = this.parseItem();
      if (!item) return null;
      items.push(item);
      if (this.peek() !== ")" && this.peek() !== " ") return null;
    }
    return null;
  }

  parseDictionary(): Map<string, SfMember> | null {
    const dict = new Map<string, SfMember>();
    this.skipSp();
    if (this.pos >= this.len) return dict;

    while (this.pos < this.len) {
      const key = this.parseKey();
      if (!key) return null;
      let member: SfMember;
      if (this.peek() === "=") {
        this.pos++;
        const mStart = this.pos;
        if (this.peek() === "(") {
          const list = this.parseInnerList();
          if (!list) return null;
          member = list;
        } else {
          const item = this.parseItem();
          if (!item) return null;
          member = item;
        }
        member.raw = this.input.slice(mStart, this.pos);
      } else {
        const pStart = this.pos;
        const params = this.parseParameters();
        if (!params) return null;
        member = {
          kind: "item",
          item: { type: "boolean", value: true },
          params,
          raw: this.input.slice(pStart, this.pos),
        };
      }
      dict.set(key, member);
      this.skipOws();
      if (this.pos >= this.len) break;
      if (this.peek() !== ",") return null;
      this.pos++;
      this.skipOws();
      if (this.pos >= this.len) return null; // trailing comma forbidden in RFC 8941
    }
    return dict;
  }
}

export function parseSfDictionary(raw: string): Map<string, SfMember> | null {
  const p = new Parser(raw.trim());
  const dict = p.parseDictionary();
  if (!dict || p.pos !== p.len) return null;
  return dict;
}

export function parseSfItem(raw: string): SfItem | null {
  const p = new Parser(raw.trim());
  const item = p.parseItem();
  if (!item || p.pos !== p.len) return null;
  return item;
}

function serializeParams(params: SfParams): string {
  let out = "";
  for (const [k, v] of params.entries()) {
    out += v.type === "boolean" && v.value === true ? `;${k}` : `;${k}=${serializeBareItem(v)}`;
  }
  return out;
}

/** Strict RFC 8941 section 4.1 serialization of an item with its parameters. */
export function serializeSfItem(item: SfItem): string {
  return serializeBareItem(item.item) + serializeParams(item.params);
}

/**
 * Strict serialization of a dictionary member's value. RFC 9421 section 2.1.2 signs this form, not
 * the bytes on the wire: `c=(a   b)` is signed as `(a b)`, and a bare key is signed as `?1`.
 */
export function serializeSfMember(member: SfMember): string {
  if (member.kind === "item") return serializeSfItem(member);
  return `(${member.items.map(serializeSfItem).join(" ")})${serializeParams(member.params)}`;
}

function serializeBareItem(item: SfBareItem): string {
  switch (item.type) {
    case "string":
      return `"${item.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    case "token":
      return item.value;
    case "integer":
      return String(item.value);
    case "decimal":
      return Number.isInteger(item.value) ? `${item.value}.0` : String(item.value);
    case "boolean":
      return item.value ? "?1" : "?0";
    case "binary":
      return `:${encodeBase64(item.value)}:`;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
