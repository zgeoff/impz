import type { Fallback, ImpEvent } from '@impz/api';

export interface LastBoot {
  readonly cause: 'unknown' | 'restored' | 'cold';
  readonly reason?: string;
  readonly fallback?: Fallback;

  // set when the boot gave the imp a new identity: a memory fork's first wake or a boot template
  readonly restoredFrom?: 'fork' | 'template';
}

// A woke event is a boot from memory, and a booted event a cold one, so the newest of either
// event for the imp is its last boot.
export function pickLastBoot(
  events: readonly ImpEvent[],
  impID: string,
  previous: LastBoot,
): LastBoot {
  let last = previous;

  for (const event of events) {
    if (event.ev !== 'ImpChanged' || event.imp.id !== impID) {
      continue;
    }

    if (event.reason === 'woke') {
      last = {
        cause: 'restored',
        ...(event.detail?.restoredFrom !== undefined && {
          restoredFrom: event.detail.restoredFrom,
        }),
      };
    } else if (event.reason === 'booted') {
      last = {
        cause: 'cold',
        ...(event.detail?.coldBootReason !== undefined && {
          reason: event.detail.coldBootReason,
        }),
        ...(event.detail?.fallback !== undefined && {
          fallback: event.detail.fallback,
        }),
        ...(event.detail?.restoredFrom !== undefined && {
          restoredFrom: event.detail.restoredFrom,
        }),
      };
    }
  }

  return last;
}
