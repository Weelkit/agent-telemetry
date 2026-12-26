/**
 * Getting events to a sink: which failures are worth another try, how long to wait, and what to tell
 * the operator. A retry sends the same events with the same ids.
 *
 * | Answer                      | Action                              |
 * |-----------------------------|-------------------------------------|
 * | 2xx                         | done                                |
 * | 401, 403                    | drop, pause for 5 minutes, report   |
 * | 408, 429, 5xx, no answer    | try again with growing pauses       |
 * | anything else, such as 400  | drop and report: it would fail again|
 */

import { describeError, warn } from "./detached";
import { readCapped } from "./download";
import type { TelemetryEvent, TelemetrySink } from "./types";

export class DeliveryError extends Error {
  override readonly name = "DeliveryError";
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  constructor(message: string, info: { status?: number; retryable?: boolean; retryAfterMs?: number } = {}) {
    super(message);
    this.status = info.status;
    this.retryable = info.retryable ?? false;
    this.retryAfterMs = info.retryAfterMs;
  }
}

const HINTS: Record<number, string> = {
  401: "Check the ingest key.",
  403: "Check the ingest key.",
  404: "Check the endpoint URL.",
  413: "Lower maxBatchSize.",
};

export interface PostOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

/** POSTs a body and throws a `DeliveryError` for anything but success. Returns the answer's JSON, if any. */
export async function post(
  body: string,
  contentType: string,
  opts: PostOptions,
  retryable = (status: number) => status === 408 || status === 429 || status >= 500,
): Promise<unknown> {
  let res: Response;
  try {
    // Called as a plain function: Workers reject `fetch` with another `this`.
    const fetcher = opts.fetcher ?? fetch;
    res = await fetcher(opts.url, {
      method: "POST",
      headers: { "content-type": contentType, ...opts.headers },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
  } catch (err) {
    throw new DeliveryError(`no answer (${err instanceof Error ? err.name : "network error"})`, { retryable: true });
  }
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    const { status } = res;
    const after = Number(res.headers.get("retry-after"));
    throw new DeliveryError(`HTTP ${status || "redirect"}.${HINTS[status] ? ` ${HINTS[status]}` : ""}`, {
      status,
      retryable: retryable(status),
      ...(after > 0 ? { retryAfterMs: Math.min(after, 300) * 1000 } : {}),
    });
  }
  try {
    const text = await readCapped(res, 65_536);
    return text.startsWith("{") ? JSON.parse(text) : undefined;
  } catch {
    void res.body?.cancel().catch(() => {});
    return undefined;
  }
}

const AUTH_PAUSE_MS = 5 * 60_000;
const REPORT_EVERY_MS = 60_000;
const FAILURE_PAUSE_MS = 30_000;

export interface CourierOptions {
  maxRetries: number;
  /** First pause between tries. Doubles each time, with jitter. */
  backoffMs?: number;
  /** Longest time one try may take, for sinks without a timeout of their own. */
  timeoutMs?: number;
  /** Give up instead of pausing longer than this. Default: no limit. */
  maxPauseMs?: number;
  /**
   * Send nothing for 30 seconds after this many batches in a row were given up. For platforms where every
   * visit makes its own delivery, and each try counts against a limit. Default: never.
   */
  pauseAfter?: number;
  now?: () => number;
}

/** Sends batches to one sink and keeps count. */
export class Courier {
  delivered = 0;
  dropped = 0;
  private pausedUntil = 0;
  private failuresInARow = 0;
  private lastReport = -Infinity;
  private unreported = 0;
  private readonly sink: TelemetrySink;
  private readonly opts: CourierOptions;

  constructor(sink: TelemetrySink, opts: CourierOptions) {
    this.sink = sink;
    this.opts = opts;
  }

  /** Never throws. Resolves when the batch was delivered or given up. `signal` ends the waiting. */
  async send(events: TelemetryEvent[], signal?: AbortSignal): Promise<boolean> {
    if (events.length === 0) return true;
    const now = this.opts.now ?? Date.now;
    if (now() < this.pausedUntil) return this.giveUp(events.length, null);
    for (let attempt = 0; ; attempt++) {
      try {
        await withTimeout(this.sink.send(events), this.opts.timeoutMs ?? 10_000);
        this.delivered += events.length;
        this.failuresInARow = 0;
        return true;
      } catch (err) {
        const known = err instanceof DeliveryError ? err : null;
        if (known?.status === 401 || known?.status === 403) this.pausedUntil = now() + AUTH_PAUSE_MS;
        const pause = known?.retryable
          ? (known.retryAfterMs ?? (this.opts.backoffMs ?? 500) * 2 ** attempt * (0.5 + Math.random() / 2))
          : Infinity;
        if (!known?.retryable || attempt >= this.opts.maxRetries || signal?.aborted || pause > (this.opts.maxPauseMs ?? Infinity)) {
          if (++this.failuresInARow >= (this.opts.pauseAfter ?? Infinity)) this.pausedUntil = Math.max(this.pausedUntil, now() + FAILURE_PAUSE_MS);
          return this.giveUp(events.length, err);
        }
        await sleep(pause, signal);
      }
    }
  }

  /** Counts events that never reached a sink, for example because the queue was full. */
  drop(count: number, reason: string): void {
    this.giveUp(count, new Error(reason));
  }

  private giveUp(count: number, err: unknown): false {
    this.dropped += count;
    this.unreported += count;
    const now = (this.opts.now ?? Date.now)();
    if (err !== null && now - this.lastReport >= REPORT_EVERY_MS) {
      warn(`${this.unreported} event(s) not delivered: ${describeError(err).replace(/^(?:Delivery)?Error: /, "")}`);
      this.lastReport = now;
      this.unreported = 0;
    }
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    // A program that is otherwise finished should reach `beforeExit`, which sends what is left at once.
    (timer as { unref?: () => void }).unref?.();
    signal?.addEventListener("abort", done);
  });
}

function withTimeout(work: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeliveryError(`the sink did not finish within ${ms / 1000} s`)), ms);
    // A sink that hangs must not keep a finished program alive. `shutdown` has a time limit of its own.
    (timer as { unref?: () => void }).unref?.();
    Promise.resolve(work).then(
      () => (clearTimeout(timer), resolve()),
      (err: unknown) => (clearTimeout(timer), reject(err)),
    );
  });
}
