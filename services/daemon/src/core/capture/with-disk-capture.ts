import { toSettledResult } from '@zgeoff/std';
import { ImpdError } from '../../platform/errors/impd-error';
import type { CaptureDiskRequest } from './create-capture-operation';

export interface CaptureFreezer {
  readonly freeze: () => Promise<void>;

  // held: it was frozen until this call. expired: it had thawed itself. unknown: an older agent,
  // and the core's clock decides.
  readonly thaw: () => Promise<'held' | 'expired' | 'unknown'>;
}

const LEGACY_FREEZE_LIMIT_MS = 9000;

export async function withDiskCapture<T>(
  guest: CaptureFreezer,
  now: () => number,
  copy: () => Promise<T>,
  options: Readonly<{
    isBestEffort: boolean;
    onWarning?: CaptureDiskRequest['onWarning'];
  }>,
): Promise<{ readonly value: T; readonly isSynced: boolean }> {
  const isBestEffort = options.isBestEffort;
  const startedAtMs = now();

  const frozen = await toSettledResult(Promise.try(guest.freeze));

  const copied =
    frozen.status === 'fulfilled' || isBestEffort
      ? await toSettledResult(Promise.try(copy))
      : frozen;

  const elapsedMs = now() - startedAtMs;
  const isWithinLegacyLimit = elapsedMs >= 0 && elapsedMs <= LEGACY_FREEZE_LIMIT_MS;

  const thawed = await toSettledResult(Promise.try(guest.thaw));

  const isProven =
    thawed.status === 'fulfilled' &&
    (thawed.value === 'held' || (thawed.value === 'unknown' && isWithinLegacyLimit));

  if (frozen.status === 'rejected' && isBestEffort) {
    options.onWarning?.('freeze', frozen.reason);
  }

  if (thawed.status === 'rejected') {
    options.onWarning?.('thaw', thawed.reason);
  }

  if (isBestEffort && copied.status === 'fulfilled') {
    return {
      value: copied.value,
      isSynced: frozen.status === 'fulfilled' && isProven,
    };
  }

  if (
    copied.status === 'rejected' &&
    (isBestEffort || frozen.status === 'fulfilled' || thawed.status === 'fulfilled')
  ) {
    throw copied.reason instanceof Error
      ? copied.reason
      : new Error('The disk was not captured.', { cause: copied.reason });
  }

  if (copied.status === 'fulfilled' && isProven) {
    return { value: copied.value, isSynced: true };
  }

  throw new ImpdError('FREEZE_LOST', {
    message: 'The guest freeze could not be confirmed through the disk copy.',
    ...(thawed.status === 'rejected' && { cause: thawed.reason }),
  });
}
