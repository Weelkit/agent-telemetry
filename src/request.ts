/** Small readers for parts of a request that its sender controls completely. */

const HOST_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/** The pattern alone is not enough: `shop.example:99999` and `1.2.3.4.5` fit it, and `new URL` throws. */
export function isHost(text: string): boolean {
  if (!HOST_RE.test(text)) return false;
  try {
    return new URL(`http://${text}/`).host !== "";
  } catch {
    return false;
  }
}

/** Real ones have up to about 600 characters. The limit keeps every pattern applied to it cheap. */
export const userAgentOf = (headers: Headers): string => (headers.get("user-agent") ?? "").trim().slice(0, 1024);
