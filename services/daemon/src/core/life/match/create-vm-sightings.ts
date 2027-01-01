import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';

interface SightingReaders {
  readonly now: () => number;
  readonly probeVm: (handle: VmHandle) => Promise<boolean>;

  // null on a host whose threads impd can't read
  readonly threads: {
    readonly readThreadIds: (handle: VmHandle) => Promise<readonly number[]>;
  } | null;
}

interface Sighting {
  readonly impID: string;
  readonly seenAtMs: number;

  // A thread that an oops killed leaves the task list before the process dies,
  // so the set keeps every thread seen at any look.
  readonly threadIDs: ReadonlySet<number>;
}

export interface VMSightings {
  // The first look at a VM. It forgets the imp's earlier VM, whose thread IDs the kernel may have
  // given to another process since.
  readonly lookAtNew: (impID: string, handle: VmHandle) => Promise<void>;
  readonly lookAt: (impID: string, handle: VmHandle) => Promise<void>;

  // when a look last found the VM alive
  readonly readLastSeenAt: (vmID: string) => Date | null;

  // the VMs that had the thread at any look
  readonly listThreadOwners: (threadID: number) => readonly string[];

  // Forgets each VM that is gone, but keeps the ones named. An imp may still count on those, until
  // the check of the imp has read what became of its VM.
  readonly forgetGone: (kept: ReadonlySet<string>) => Promise<void>;
}

export function createVMSightings(readers: SightingReaders): VMSightings {
  const sightings = new Map<string, Sighting>();

  const lookAt = async (impID: string, handle: VmHandle): Promise<void> => {
    const nowMs = readers.now();
    const wasKnown = sightings.has(handle.vmId);

    const isAlive = await readers.probeVm(handle);
    const threadIDs = await readers.threads?.readThreadIds(handle);

    const known = sightings.get(handle.vmId);

    // a VM that is gone, or that the imp's next VM replaced during the look, isn't added again
    if (known === undefined && (wasKnown || !isAlive)) {
      return;
    }

    sightings.set(handle.vmId, {
      impID,
      seenAtMs: known === undefined || isAlive ? nowMs : known.seenAtMs,
      threadIDs: new Set([...(known?.threadIDs ?? []), ...(threadIDs ?? [])]),
    });
  };

  return {
    lookAtNew: async (impID, handle) => {
      for (const [vmID, seen] of sightings) {
        if (seen.impID === impID && vmID !== handle.vmId) {
          sightings.delete(vmID);
        }
      }

      await lookAt(impID, handle);
    },
    lookAt,
    readLastSeenAt: (vmID) => {
      const seen = sightings.get(vmID);

      return seen === undefined ? null : new Date(seen.seenAtMs);
    },
    listThreadOwners: (threadID) =>
      [...sightings].filter(([, seen]) => seen.threadIDs.has(threadID)).map(([vmID]) => vmID),
    forgetGone: async (kept) => {
      for (const vmID of [...sightings.keys()].filter((id) => !kept.has(id))) {
        const isAlive = await readers.probeVm(buildFirecrackerHandle(vmID));

        if (!isAlive) {
          sightings.delete(vmID);
        }
      }
    },
  };
}
