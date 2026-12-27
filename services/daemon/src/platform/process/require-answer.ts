import type { Clock } from '@zgeoff/std';
import { requireWithin } from './require-within';

const LIMIT_MS = 2000;

export async function requireAnswer<T>(
  clock: Pick<Clock, 'now' | 'schedule'>,
  name: string,
  read: () => Promise<T>,
): Promise<T> {
  const deadlineMs = clock.now() + LIMIT_MS;
  const buildTimeout = () => new Error(`No answer from ${name} within 2 seconds`);

  const result = await requireWithin(
    Promise.resolve().then(read),
    LIMIT_MS,
    buildTimeout,
    clock.schedule,
  );

  if (clock.now() >= deadlineMs) {
    throw buildTimeout();
  }

  return result;
}
