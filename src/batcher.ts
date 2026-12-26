/**
 * Collects events in a process that keeps running (Node, Bun, Deno) and sends them in batches.
 * Workers and other platforms with `waitUntil` do not use it.
 */

import { Courier } from "./delivery";
import { reportInternalError } from "./detached";
import { nodeProcess } from "./platform";
import type { TelemetryEvent, TelemetrySink } from "./types";

export interface BatcherOptions {
  /** Most events in one delivery. Default 50. */
  maxBatchSize?: number;
  /** Longest time an event waits. Default 5000. */
  flushIntervalMs?: number;
  /** Most events kept while the sink is unreachable. The oldest are dropped first. Default 5000. */
  maxQueueSize?: number;
  /** Pause before the first retry. Default 1000. */
  backoffMs?: number;
}

/** Batchers with events in them. One listener serves all, however many observers a program creates. */
const waiting = new Set<EventBatcher>();
let listening = false;

function sendBeforeExit(batcher: EventBatcher): void {
  waiting.add(batcher);
  if (listening) return;
  listening = true;
  nodeProcess()?.on?.("beforeExit", () => {
    for (const b of waiting) void b.shutdown();
  });
}

export class EventBatcher {
  private queue: TelemetryEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private draining: Promise<void> | undefined;
  private readonly courier: Courier;
  private stop = new AbortController();
  private readonly maxBatch: number;
  private readonly interval: number;
  private readonly maxQueue: number;

  constructor(sink: TelemetrySink, opts: BatcherOptions = {}) {
    this.courier = new Courier(sink, { maxRetries: 4, backoffMs: opts.backoffMs ?? 1000 });
    this.maxBatch = Math.min(500, Math.max(1, opts.maxBatchSize ?? 50));
    this.interval = Math.max(10, opts.flushIntervalMs ?? 5000);
    this.maxQueue = Math.max(this.maxBatch, opts.maxQueueSize ?? 5000);
  }

  get stats(): { queued: number; delivered: number; dropped: number } {
    return { queued: this.queue.length, delivered: this.courier.delivered, dropped: this.courier.dropped };
  }

  add(event: TelemetryEvent): void {
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
      this.courier.drop(1, "the queue is full");
    }
    this.queue.push(event);
    sendBeforeExit(this);
    if (this.queue.length >= this.maxBatch) void this.flush();
    else if (this.timer === undefined && !this.draining) {
      this.timer = setTimeout(() => void this.flush(), this.interval);
      // Waiting for more events must not keep a finished program alive.
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** Sends everything queued. Calls made meanwhile share the same loop, so batches never overlap. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    return (this.draining ??= this.drain()
      .catch(reportInternalError) // Nobody awaits this one, and an unhandled rejection ends the host process.
      .finally(() => {
        this.draining = undefined;
      }));
  }

  private async drain(): Promise<void> {
    this.stop = new AbortController();
    while (this.queue.length > 0) await this.courier.send(this.queue.splice(0, this.maxBatch), this.stop.signal);
    waiting.delete(this);
  }

  /**
   * Sends what is left and resolves within `deadlineMs`, whatever the sink does. Events that could not
   * be sent by then are counted as dropped.
   */
  async shutdown(deadlineMs = 5000): Promise<void> {
    // Half the time for normal retries, then one last try per batch.
    const hurry = setTimeout(() => this.stop.abort(), deadlineMs / 2);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.flush(),
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, deadlineMs);
      }),
    ]);
    clearTimeout(hurry);
    clearTimeout(deadline);
    if (this.queue.length > 0) {
      this.courier.drop(this.queue.length, "the process is stopping");
      this.queue = [];
    }
    this.stop = new AbortController();
    waiting.delete(this);
  }
}
