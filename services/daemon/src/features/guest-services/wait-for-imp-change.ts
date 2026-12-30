import { match } from 'ts-pattern';
import type { GuestEvents, ImpTarget, StartTimer } from './types';

export function waitForImpChange(
  context: Readonly<{ events: GuestEvents; startTimer: StartTimer }>,
  target: Readonly<ImpTarget>,
  signal: Readonly<AbortSignal>,
  timeoutMs: number,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  const waiting = Promise.withResolvers<void>();

  const stopWaiting = (): void => {
    cancelTimer();
    unsubscribe();

    signal.removeEventListener('abort', stopWaiting);
    waiting.resolve();
  };

  const unsubscribe = context.events.subscribe((event) => {
    if (isTargetImp(target, event)) {
      stopWaiting();
    }
  });

  const cancelTimer = context.startTimer(stopWaiting, timeoutMs);

  signal.addEventListener('abort', stopWaiting, { once: true });

  return waiting.promise;
}

function isTargetImp(
  target: Readonly<ImpTarget>,
  imp: Readonly<{ id: string; name: string }>,
): boolean {
  return match(target)
    .with({ kind: 'resolved' }, (resolved) => resolved.imp.id === imp.id)
    .with({ kind: 'name' }, (named) => named.name === imp.name)
    .with({ kind: 'none' }, () => false)
    .exhaustive();
}
