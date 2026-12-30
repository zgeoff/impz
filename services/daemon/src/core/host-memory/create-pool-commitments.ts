import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { PoolCap } from '../../vm/host/host-resources';
import { pickPoolCommitment } from './pick-pool-commitment';
import type { PoolReading } from './pick-pool-commitment';

interface Commitment {
  readonly owner?: string | undefined;
  readonly mib: number;

  // a grow admitted whose plug is not sent yet, and what was promised before it
  readonly grant?: { readonly previousMib: number; readonly isApplied: boolean };
}

// The pool MiB promised to each elastic pool imp. The imp's cgroup is capped at the same figure:
// a promise rises only once the cap has risen, and falls only once the kernel took the lower cap.
// An imp with no promise here counts its whole charge, and so does every imp on a host with no cap.
export interface PoolCommitments {
  readonly isEnforced: boolean;
  readonly read: (impId: string) => number | null;

  // the promise of an admitted VM, which replaces any earlier one; where the cap did not take it,
  // no promise is left, false, and the caller claims the VM's whole charge
  readonly write: (impId: string, mib: number, owner?: string, isStart?: boolean) => boolean;
  readonly claimStart: (vmID: string, mib: number, impID: string) => (() => void) | null;

  // raises the promise to at least mib; false where the cap did not take it, or for an imp with no
  // promise, whose whole charge a new one would lower
  readonly raise: (impId: string, mib: number) => boolean;

  // raise, held against every settle until keepGrow or releaseGrow
  readonly grow: (impId: string, mib: number) => boolean;
  readonly raiseGrow: (vmID: string) => boolean;
  readonly isGrowing: (vmID: string) => boolean;
  readonly keepGrow: (impId: string) => void;
  readonly releaseGrow: (impId: string) => void;

  // whether a settle of this reading could change the promise
  readonly isStale: (impId: string, reading: Omit<PoolReading, 'heldMib'>) => boolean;
  readonly settle: (impId: string, reading: PoolReading) => void;
  readonly transfer: (previousVMID: string, vmID: string) => void;
  readonly beginReading: (vmID: string) => (reading: PoolReading) => void;
  readonly forget: (vmID: string) => void;
  readonly remove: (vmID: string, impID?: string) => void;
}

export function createPoolCommitments(cap: PoolCap | null): PoolCommitments {
  const commitments = new Map<string, Commitment>();

  const read = (impId: string): number | null => commitments.get(impId)?.mib ?? null;

  const setCap = (impID: string, mib: number | null, vmID: string, isStart = false): boolean => {
    try {
      return cap?.setMib(impID, mib, vmID, isStart) === true;
    } catch (error) {
      getImpdLogger('governor').warning('could not write the pool cap of VM {vmID}: {error}', {
        vmID,
        error: String(error),
      });

      return false;
    }
  };

  const writeCapped = (impId: string, commitment: Commitment, isStart = false): boolean => {
    if (!setCap(commitment.owner ?? impId, commitment.mib, impId, isStart)) {
      return false;
    }

    commitments.set(impId, commitment);

    return true;
  };

  const settle = (vmID: string, reading: PoolReading) => {
    const current = commitments.get(vmID);

    if (current?.grant !== undefined) {
      return;
    }

    const currentMib = current?.mib ?? null;
    const nextMib = pickPoolCommitment(currentMib, reading);

    if (nextMib !== null && nextMib !== currentMib) {
      writeCapped(vmID, { owner: current?.owner, mib: nextMib });
    }
  };

  return {
    isEnforced: cap !== null,
    read,
    write: (impId, mib, owner, isStart) => writeCapped(impId, { mib, owner }, isStart),
    claimStart: (vmID, mib, impID) => {
      const previous = commitments.get(vmID);
      const installed = { owner: impID, mib };

      if (previous?.grant !== undefined || !writeCapped(vmID, installed, true)) {
        return null;
      }

      return () => {
        if (commitments.get(vmID) !== installed) {
          return;
        }

        if (previous === undefined) {
          commitments.delete(vmID);

          setCap(impID, null, vmID);
        } else if (!writeCapped(vmID, previous)) {
          commitments.set(vmID, { owner: impID, mib: Math.max(previous.mib, installed.mib) });
        }
      };
    },
    raise: (vmID, mib) => {
      const current = commitments.get(vmID);

      if (current === undefined) {
        return false;
      }

      const grant = current.grant;
      const floorMib = grant?.previousMib ?? current.mib;
      const installedMib = grant?.isApplied === false ? floorMib : current.mib;

      if (mib <= floorMib) {
        return true;
      }

      if (mib > installedMib && !setCap(current.owner ?? vmID, mib, vmID)) {
        return false;
      }

      const raised = { owner: current.owner, mib: Math.max(current.mib, mib) };

      const next =
        grant === undefined ? raised : { ...raised, grant: { ...grant, previousMib: mib } };

      commitments.set(vmID, next);

      return true;
    },
    grow: (vmID, mib) => {
      const current = commitments.get(vmID);

      if (current === undefined || current.grant !== undefined) {
        return false;
      }

      commitments.set(vmID, {
        ...current,
        mib: Math.max(current.mib, mib),
        grant: { previousMib: current.mib, isApplied: false },
      });

      return true;
    },
    raiseGrow: (vmID) => {
      const current = commitments.get(vmID);

      if (current?.grant === undefined || current.grant.isApplied) {
        return true;
      }

      return writeCapped(vmID, { ...current, grant: { ...current.grant, isApplied: true } });
    },
    isGrowing: (vmID) => commitments.get(vmID)?.grant !== undefined,
    keepGrow: (impId) => {
      const commitment = commitments.get(impId);

      if (commitment !== undefined) {
        commitments.set(impId, { owner: commitment.owner, mib: commitment.mib });
      }
    },
    releaseGrow: (impId) => {
      const commitment = commitments.get(impId);

      if (commitment?.grant === undefined) {
        return;
      }

      const previous = { owner: commitment.owner, mib: commitment.grant.previousMib };

      if (!commitment.grant.isApplied) {
        commitments.set(impId, previous);
      } else if (!writeCapped(impId, previous)) {
        commitments.set(impId, { owner: commitment.owner, mib: commitment.mib });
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
    settle,
    beginReading: (vmID) => {
      const initial = commitments.get(vmID);

      return (reading) => {
        if (initial !== undefined && commitments.get(vmID) === initial) {
          settle(vmID, reading);
        }
      };
    },
    transfer: (previousVMID, vmID) => {
      const commitment = commitments.get(previousVMID);

      if (commitment !== undefined) {
        commitments.delete(previousVMID);

        if (!commitments.has(vmID)) {
          commitments.set(vmID, commitment);
        }
      }
    },
    forget: (vmID) => {
      commitments.delete(vmID);
    },
    remove: (vmID, impID) => {
      const commitment = commitments.get(vmID);

      commitments.delete(vmID);

      const owner = commitment === undefined ? impID : (commitment.owner ?? vmID);

      if (owner !== undefined) {
        setCap(owner, null, vmID);
      }
    },
  };
}
