import type { ObservedImpFact } from '../../state/types';

// A stop of impd refuses the boot inside a restore or a restart, which is no answer about the
// guest. Throwing leaves the work open, so the next start boots the imp.
export function requireUncutBoot(
  stopping: AbortSignal | undefined,
  fact: ObservedImpFact | null,
): void {
  if (stopping?.aborted === true && (fact?.kind === 'stopped' || fact?.kind === 'failed')) {
    throw new Error(`impd stopped during the boot: ${fact.error ?? 'the boot was refused'}`);
  }
}
