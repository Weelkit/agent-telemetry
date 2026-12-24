/** What the commands share. */

export class UsageError extends Error {}

const color = (code: number) => (s: string) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = color(1);
export const dim = color(2);
export const red = color(31);
export const green = color(32);
export const yellow = color(33);

export function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

/** Headers, paths and log lines come from strangers. Control characters could rewrite the terminal. */
export function clean(text: string, max = 200): string {
  // eslint-disable-next-line no-control-regex
  const safe = text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "?");
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
}

export function parseUrl(text: string | undefined): URL {
  if (!text) throw new UsageError("Which address? For example: https://shop.example/pricing");
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${/^(?:localhost|127\.)/.test(text) ? "http" : "https"}://${text}`);
    // `mailto:jane@shop.example` would become the user "mailto" at shop.example.
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username) return url;
  } catch {
    // Reported below.
  }
  throw new UsageError(`Not a web address: ${clean(text)}`);
}

export function parseHeaders(lines: readonly string[] = []): Headers {
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    try {
      if (colon < 1) throw new Error();
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    } catch {
      throw new UsageError(`Not a header: ${clean(line)}. Write it as "Name: value".`);
    }
  }
  return headers;
}
