import type { Clock } from '@zgeoff/std';

export type Repeat = (durationMs: number, tick: () => void) => () => void;

// Ticks every duration, on the clock.
export function buildClockRepeat(clock: Pick<Clock, 'schedule'>): Repeat {
  return (durationMs, tick) => {
    const next: { cancel: (() => void) | null } = { cancel: null };

    const arm = (): void => {
      next.cancel = clock.schedule(() => {
        arm();
        tick();
      }, durationMs);
    };

    arm();

    return () => {
      next.cancel?.();
    };
  };
}
