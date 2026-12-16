/**
 * Injectable clock. Production uses wall time; tests and the LIVE simulation
 * advance a virtual clock so that deadlines, backoff and timeouts are deterministic.
 */
let offsetMs = 0;
let frozen: number | null = null;

export const clock = {
  now(): Date {
    return new Date(frozen ?? Date.now() + offsetMs);
  },
  ms(): number {
    return frozen ?? Date.now() + offsetMs;
  },
  set(d: Date) {
    frozen = d.getTime();
  },
  advance(ms: number) {
    if (frozen !== null) frozen += ms;
    else offsetMs += ms;
  },
  reset() {
    offsetMs = 0;
    frozen = null;
  },
};

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
