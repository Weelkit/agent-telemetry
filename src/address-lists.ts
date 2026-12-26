/**
 * Keeps the vendors' address lists current while the process runs.
 *
 * The package brings a copy of every list, and vendors add addresses between two releases. When a visitor names a
 * bot, its address is not on that bot's list and our copy is more than a day old, the list is fetched again in the
 * background. The next visits are compared with the new copy.
 *
 * - One attempt per list and day, whether it works or not. So forged User-Agents cannot make the SDK flood a vendor.
 * - Only the addresses in the registry. No request has an influence on them, and nothing about a visitor is sent.
 * - No redirects, a size limit, and the same rules as for a list that goes into the package. If anything is wrong
 *   with the answer, the old copy stays with its old date.
 */

import type { IpSnapshotData, IpSnapshotMatcher } from "./cidr";
import { runDetached } from "./detached";
import { FETCH_TIMEOUT_MS, readCapped, withTimeout } from "./download";
import { extractPrefixes, reviewFeed } from "./feeds";
import { createSnapshotMatcher, DEFAULT_IP_SNAPSHOT, FEEDS } from "./registry";

const DAY_MS = 86_400_000;
/** Five times what the largest list needs today. */
const MAX_LIST_BYTES = 256 * 1024;

export class AddressLists {
  /** When each document was last asked for. Several lists can be in one document. */
  private readonly asked = new Map<string, number>();

  constructor(
    private readonly matcher: IpSnapshotMatcher,
    private readonly bundled: IpSnapshotData,
  ) {}

  /** Asks for a new copy if today's attempt is still open. False: the copy we have is the best there is for now. */
  refresh(feedId: string, nowMs: number, waitUntil?: (p: Promise<unknown>) => void): boolean {
    const feed = FEEDS.get(feedId);
    const url = feed?.url;
    const maxAgeMs = Math.min(DAY_MS, Math.max(30 * 60_000, (feed?.mismatchMaxAgeHours ?? 24) * 3_600_000));
    if (!url || (this.matcher.ageSec(feedId, nowMs) ?? 0) * 1000 <= maxAgeMs) return false;
    const last = this.asked.get(url) ?? -Infinity;
    if (nowMs - last < DAY_MS) return nowMs - last < 2 * FETCH_TIMEOUT_MS; // The answer may be on its way.
    this.asked.set(url, nowMs);
    // A list that cannot be renewed is no error of the application. The observer tells the operator when it matters.
    void runDetached(() => this.load(url, nowMs).catch(() => {}), waitUntil);
    return true;
  }

  private async load(url: string, nowMs: number): Promise<void> {
    const res = await withTimeout(
      fetch(url, { redirect: "manual", headers: { "user-agent": "agent-telemetry (address lists)" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
    );
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const text = await withTimeout(readCapped(res, MAX_LIST_BYTES));
    for (const [id, feed] of FEEDS) {
      if (feed.url !== url) continue;
      const list = extractPrefixes(text, feed);
      if (reviewFeed({ feed, ...list, oldCidrs: this.matcher.cidrs(id) }).length === 0) this.matcher.renew(id, list.cidrs, nowMs);
    }
  }

  /** Back to what the package brings. For tests. */
  clear(): void {
    this.asked.clear();
    for (const [id, { cidrs, fetchedAt }] of Object.entries(this.bundled.feeds)) this.matcher.renew(id, cidrs, Date.parse(fetchedAt));
  }
}

/** Shared by every observer in this process or isolate, like the matcher. */
export const addressLists = new AddressLists(createSnapshotMatcher(), DEFAULT_IP_SNAPSHOT);
