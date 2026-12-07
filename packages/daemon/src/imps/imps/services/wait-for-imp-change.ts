import { match } from 'ts-pattern';
import type { ImpEventLog } from '../../../platform/db/create-imp-event-log';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import type { StartTimer } from '../../../platform/process/start-timer';

export function waitForImpChange(
  context: Readonly<{ events: Pick<ImpEventLog, 'subscribe'>; startTimer: StartTimer }>,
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
    if ('imp' in event && isTargetImp(target, event.imp)) {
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
