import { toSettledResult } from '@zgeoff/std';
import { ImpdError } from '../../platform/errors/impd-error';
import type { VmDriver } from '../drivers/vm/types';

export interface CaptureFreezer {
  readonly freeze: () => Promise<void>;
  readonly thaw: () => ReturnType<VmDriver['thaw']>;
}

const LEGACY_FREEZE_LIMIT_MS = 9000;

export async function withSyncedCapture<T>(
  guest: CaptureFreezer,
  now: () => number,
  copy: () => Promise<T>,
): Promise<T> {
  const startedAtMs = now();

  const frozen = await toSettledResult(Promise.try(guest.freeze));

  const copied = frozen.status === 'fulfilled' ? await toSettledResult(Promise.try(copy)) : frozen;
  const elapsedMs = now() - startedAtMs;

  const thawed = await toSettledResult(Promise.try(guest.thaw));

  if (
    copied.status === 'rejected' &&
    (frozen.status === 'fulfilled' || thawed.status === 'fulfilled')
  ) {
    throw copied.reason instanceof Error
      ? copied.reason
      : new Error('The disk was not captured.', { cause: copied.reason });
  }

  if (
    copied.status === 'fulfilled' &&
    thawed.status === 'fulfilled' &&
    (thawed.value === 'held' ||
      (thawed.value === 'unknown' && elapsedMs >= 0 && elapsedMs <= LEGACY_FREEZE_LIMIT_MS))
  ) {
    return copied.value;
  }

  throw new ImpdError('FREEZE_LOST', {
    message: 'The guest freeze could not be confirmed through the disk copy.',
    ...(thawed.status === 'rejected' && { cause: thawed.reason }),
  });
}
