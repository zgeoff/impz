import type { Clock } from '@zgeoff/std';

export type After = (durationMs: number, fire: () => void) => () => void;

// Fires once, on the clock.
export function buildClockAfter(clock: Pick<Clock, 'schedule'>): After {
  return (durationMs, fire) => clock.schedule(fire, durationMs);
}
