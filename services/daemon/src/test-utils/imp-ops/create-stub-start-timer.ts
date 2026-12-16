import type { StartTimer } from '../../platform/process/start-timer';

interface StubTimer {
  readonly durationMs: number;
  readonly fire: () => void;
  readonly isCancelled: () => boolean;
}

// A timer that fires only when the test says so, and keeps each one that was started
export function createStubStartTimer() {
  const started: StubTimer[] = [];

  const startTimer: StartTimer = (fire, durationMs) => {
    let isCancelled = false;

    started.push({ durationMs, fire, isCancelled: () => isCancelled });

    return () => {
      isCancelled = true;
    };
  };

  return {
    startTimer,
    started,

    // the timers that nothing has cancelled
    readWaiting: () => started.filter((timer) => !timer.isCancelled()),
  };
}
