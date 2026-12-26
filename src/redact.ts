/**
 * Removes personal data and secrets from paths and names before they leave the process. Reset links,
 * invitations and unsubscribe links carry both, and nobody needs them to count page views.
 *
 * The formats that are recognized are listed in SECURITY.md. Keep the two in step.
 */

/** One character before the `@` is enough. Asking for all of them would try every start of a long path. */
const EMAIL_RE = /[^\s/@]@+[^\s/@]+\.[a-z]{2,}/i;
const JWT_RE = /^ey[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?$/;
/** Anywhere in a segment: `inv_<uuid>.pdf`. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Shops and social networks number their pages with up to 19 digits, so those stay. */
const LONG_NUMBER_RE = /\d{20}/;
const MAX_PATH = 1024;

/** Runs of letters or digits. A capital before small letters belongs to them: `iPhone15Pro` has 4. */
const WORDS_RE = /[A-Z]?[a-z]+|[A-Z]+|\d+/g;
const wordCount = (text: string) => text.match(WORDS_RE)?.length ?? 1;

/** Licence keys and backup codes: `8F3KD-29DKA-7QX2M`. Slugs such as `best-2024-news` do not count. */
function isGroupedKey(parts: string[]): boolean {
  const size = parts[0]?.length ?? 0;
  if (parts.length < 3 || size < 4 || size > 8 || !parts.every((p) => p.length === size && /^[a-z0-9]+$/i.test(p))) return false;
  const all = parts.join("");
  if (!/\d/.test(all) || !/[a-z]/i.test(all)) return false;
  return all === all.toUpperCase() || parts.filter((p) => /\d/.test(p) && /[a-z]/i.test(p)).length >= 2;
}

/**
 * 20 or more letters that are no words. Every fourth random letter is one of `jkqvwxz`. In words, even in
 * very long German ones, vowels outnumber these several times.
 */
function isLetterSoup(part: string): boolean {
  const letters = part.replace(/\d/g, "");
  if (letters.length < 20 || !/^[a-z]+$/i.test(letters)) return false;
  const count = (re: RegExp) => letters.match(re)?.length ?? 0;
  return count(/[jkqvwxz]/gi) * 2 >= count(/[aeiouy]/gi);
}

/**
 * Random strings fall apart into very short words (about 2 characters), names do not
 * (`iphone15promax256gb`: 3.8). A dashed slug is judged part by part. As a whole it is judged only when it
 * mixes capitals and small letters, because a base64url token may contain dashes too.
 *
 * Measured on 20,000 random tokens per format: all hexadecimal ones of 128 bits or more are found, and
 * 99% of base64url ones. `redactPath` in the options is there for the rest.
 */
function looksRandom(segment: string): boolean {
  if (segment.length < 14) return false;
  const parts = segment.split(/[-_.~=+/:\s,&;]/).filter(Boolean);
  if (isGroupedKey(parts) || parts.some(isLetterSoup)) return true;
  const isToken = (part: string) =>
    /^[0-9a-f]{32,}$/i.test(part) || (part.length >= 16 && /\d/.test(part) && /[a-z]/i.test(part) && part.length / wordCount(part) < 3.75);
  if (parts.some(isToken)) return true;
  const letters = parts.join("");
  if (letters.length < 18 || !/[a-z]/.test(letters) || !/[A-Z]/.test(letters)) return false;
  return letters.length / parts.reduce((n, part) => n + wordCount(part), 0) < 2.8;
}

/** Redirects encode a path more than once, and one broken escape must not hide what the others spell. */
function decode(raw: string): string {
  let text = raw;
  for (let round = 0; round < 3 && text.includes("%"); round++) {
    const before = text;
    try {
      text = decodeURIComponent(text);
    } catch {
      text = text.replace(/%([2-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
    if (text === before) break;
  }
  return text;
}

function redactSegment(raw: string): string {
  const segment = decode(raw);
  if (segment.includes("@") && EMAIL_RE.test(segment)) return ":email";
  if (JWT_RE.test(segment) || LONG_NUMBER_RE.test(segment)) return ":token";
  const rest = segment.replace(UUID_RE, ":id");
  if (looksRandom(rest)) return ":token";
  // What stands around a UUID is kept if it can stand in a path as it is.
  return rest === segment ? raw : /^[\w.:~-]+$/.test(rest) ? rest : ":id";
}

/** For names that a client chose: User-Agents, tool names, campaign names. */
export function redactText(text: string): string {
  return text.replace(/[^\s;,()/]+/g, redactSegment);
}

/** `custom` runs last and sees the already redacted path. If it fails, the path is withheld. */
export function redactPath(path: string, custom?: (path: string) => string): string {
  let out = path.slice(0, 4096).split("/").map(redactSegment).join("/");
  if (custom) {
    try {
      const own = custom(out);
      out = typeof own === "string" && own.startsWith("/") ? own : "/:redacted";
    } catch {
      out = "/:redacted";
    }
  }
  return out.slice(0, MAX_PATH);
}
