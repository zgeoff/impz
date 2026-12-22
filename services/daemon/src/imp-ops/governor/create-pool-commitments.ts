import type { PoolCap } from '../../vm/host/host-resources';
import { pickPoolCommitment } from './pick-pool-commitment';
import type { PoolReading } from './pick-pool-commitment';

interface Commitment {
  readonly mib: number;

  // a grow admitted whose plug is not sent yet, and what was promised before it
  readonly grant?: { readonly previousMib: number };
}

// The pool MiB promised to each elastic pool imp. The imp's cgroup is capped at the same figure:
// a promise rises only once the cap has risen, and falls only once the kernel took the lower cap.
// An imp with no promise here counts its whole charge, and so does every imp on a host with no cap.
export interface PoolCommitments {
  readonly isEnforced: boolean;
  readonly read: (impId: string) => number | null;

  // the promise of an admitted VM, which replaces any earlier one; where the cap did not take it,
  // no promise is left, false, and the caller claims the VM's whole charge
  readonly write: (impId: string, mib: number) => boolean;

  // raises the promise to at least mib; false where the cap did not take it, or for an imp with no
  // promise, whose whole charge a new one would lower
  readonly raise: (impId: string, mib: number) => boolean;

  // raise, held against every settle until keepGrow or releaseGrow
  readonly grow: (impId: string, mib: number) => boolean;
  readonly keepGrow: (impId: string) => void;
  readonly releaseGrow: (impId: string) => void;

  // whether a settle of this reading could change the promise
  readonly isStale: (impId: string, reading: Omit<PoolReading, 'heldMib' | 'isCapped'>) => boolean;
  readonly settle: (impId: string, reading: PoolReading) => void;
  readonly remove: (impId: string) => void;
}

export function createPoolCommitments(cap: PoolCap | null): PoolCommitments {
  const commitments = new Map<string, Commitment>();

  const read = (impId: string): number | null => commitments.get(impId)?.mib ?? null;

  const writeCapped = (impId: string, commitment: Commitment): boolean => {
    if (cap === null || !cap.setMib(impId, commitment.mib)) {
      return false;
    }

    commitments.set(impId, commitment);

    return true;
  };

  return {
    isEnforced: cap !== null,
    read,
    write: (impId, mib) => {
      const isWritten = writeCapped(impId, { mib });

      if (!isWritten) {
        commitments.delete(impId);
      }

      return isWritten;
    },
    raise: (impId, mib) => {
      const currentMib = read(impId);

      return currentMib !== null && writeCapped(impId, { mib: Math.max(currentMib, mib) });
    },
    grow: (impId, mib) => {
      const previousMib = read(impId);

      return (
        previousMib !== null &&
        writeCapped(impId, { mib: Math.max(previousMib, mib), grant: { previousMib } })
      );
    },
    keepGrow: (impId) => {
      const commitment = commitments.get(impId);

      if (commitment !== undefined) {
        commitments.set(impId, { mib: commitment.mib });
      }
    },
    releaseGrow: (impId) => {
      const commitment = commitments.get(impId);

      if (commitment?.grant === undefined) {
        return;
      }

      if (!writeCapped(impId, { mib: commitment.grant.previousMib })) {
        commitments.set(impId, { mib: commitment.mib });
      }
    },
    isStale: (impId, reading) => {
      const commitment = commitments.get(impId);

      if (cap === null || commitment?.grant !== undefined) {
        return false;
      }

      if (commitment === undefined) {
        return true;
      }

      const seenMib = reading.baseMib + Math.max(reading.pluggedMib, reading.requestedMib);

      return reading.pluggedMib === reading.requestedMib
        ? commitment.mib !== seenMib
        : commitment.mib < seenMib;
    },
    settle: (impId, reading) => {
      if (commitments.get(impId)?.grant !== undefined) {
        return;
      }

      const currentMib = read(impId);
      const nextMib = pickPoolCommitment(currentMib, reading);

      if (nextMib !== null && nextMib !== currentMib) {
        writeCapped(impId, { mib: nextMib });
      }
    },
    remove: (impId) => {
      commitments.delete(impId);
      cap?.setMib(impId, null);
    },
  };
}
