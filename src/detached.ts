/**
 * Background-task helper shared by every adapter.
 *
 * Telemetry work runs after (or beside) the customer's response, so nobody awaits it. An error in
 * such a promise becomes an unhandled rejection, and Node exits on those. `runDetached` is the only
 * way adapters may start background work: it always attaches a catch.
 */

const REPORT_INTERVAL_MS = 60_000;

/** Prints a line. A broken console must not break the host. */
export function warn(message: string): void {
  try {
    console.warn(`[agent-telemetry] ${message}`);
  } catch {
    // Nothing left to tell anybody.
  }
}

/** Anything can be thrown, also an object that cannot be turned into text. */
export function describeError(err: unknown): string {
  try {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  } catch {
    return "an error without a readable message";
  }
}

let lastReportMs = -Infinity;
let suppressed = 0;

/** Logs an internal SDK error, at most once a minute so a hostile client cannot flood the log. */
export function reportInternalError(err: unknown, nowMs = Date.now()): void {
  if (nowMs - lastReportMs < REPORT_INTERVAL_MS) {
    suppressed++;
    return;
  }
  const more = suppressed > 0 ? ` (${suppressed} earlier error(s) not shown)` : "";
  lastReportMs = nowMs;
  suppressed = 0;
  warn(`internal error, request not affected: ${describeError(err)}${more}`);
}

/** Runs a function of the operator. If it fails, that is reported, and the answer is undefined. */
export function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (err) {
    reportInternalError(err);
    return undefined;
  }
}

/**
 * The same for work that takes time. Adapters wrap everything in it that has to happen before the application
 * runs: if it fails, the application runs as if telemetry were not there.
 */
export async function prepare<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (err) {
    reportInternalError(err);
    return undefined;
  }
}

const warned = new Set<string>();

/** Prints a setup hint once per process. `id` is one of a fixed set of names, never request data. */
export function warnOnce(id: string, message: string): void {
  if (warned.has(id)) return;
  warned.add(id);
  warn(message);
}

/** Test helper: forget which hints were printed. */
export function resetWarnings(): void {
  warned.clear();
  lastReportMs = -Infinity;
  suppressed = 0;
}

/**
 * Runs `task` without ever rejecting. Registers it with `waitUntil` when the platform has one.
 * The returned promise always resolves, so callers may ignore it or await it.
 */
export function runDetached(
  task: () => Promise<unknown> | unknown,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  const p = Promise.resolve()
    .then(task)
    .then(
      () => undefined,
      (err: unknown) => reportInternalError(err),
    );
  if (waitUntil) {
    try {
      waitUntil(p);
    } catch (err) {
      reportInternalError(err);
    }
  }
  return p;
}
