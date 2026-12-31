import type { ImpRecord } from '../../../platform/db/list-imps';

// With `discard`, the imp can't wake from its memory any more, so its next start is a cold boot.
export type MemoryMatch =
  | { readonly kind: 'discard' }
  | {
      readonly kind: 'keep';

      // a wake that a restart cut before its resume left its hold on memory that the tag keeps
      readonly releasesHold: boolean;

      // a VM that the row never named may have written to the disk
      readonly stampsDisk: boolean;
    };

interface MemoryFacts {
  // whether a guest resumed from the memory that the imp sleeps on
  readonly isSpent: boolean;

  // the VM that impd just stopped for the imp, or null when there was none
  readonly stoppedVMID: string | null;
}

// Decides what to do with the memory and the disk stamp of an imp that has no VM beside it any more.
export function pickMemoryMatch(
  imp: Readonly<Pick<ImpRecord, 'state' | 'vmId'>>,
  facts: MemoryFacts,
): MemoryMatch {
  const isAsleep = imp.state === 'sleeping';

  if (isAsleep && facts.isSpent) {
    return { kind: 'discard' };
  }

  return {
    kind: 'keep',
    releasesHold: isAsleep,
    stampsDisk: facts.stoppedVMID !== null && imp.vmId === null,
  };
}
