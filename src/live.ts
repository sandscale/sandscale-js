// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/**
 * How long before a run's end its output must have reached the callbacks for the run to count as
 * streamed: a server or proxy that holds the stream delivers every chunk with the end at once.
 */
export const LIVE_MARGIN_MS = 250;

/** Tells whether output arrived while the run still ran, leaving out the time spent in the caller's callbacks. */
export class LiveOutput {
  private first?: number;
  private end?: number;
  private busy = 0;

  arrived(data: string): void {
    if (this.first === undefined && data !== '') this.first = Date.now();
  }

  call(callback: ((data: string) => void) | undefined, data: string): void {
    if (callback === undefined) return;
    const started = Date.now();
    try {
      callback(data);
    } finally {
      if (this.first !== undefined) this.busy += Date.now() - started;
    }
  }

  ended(): void {
    this.end ??= Date.now();
  }

  get streamed(): boolean {
    if (this.first === undefined) return false;
    return (this.end ?? Date.now()) - this.first - this.busy >= LIVE_MARGIN_MS;
  }
}
