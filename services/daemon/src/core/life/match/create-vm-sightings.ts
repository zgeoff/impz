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
  readonly seenAtMs: number | null;

  // A thread that an oops killed leaves the task list before the process dies,
  // so the set keeps every thread seen at any look.
  readonly threadIDs: ReadonlySet<number>;
}

export interface VMSightings {
  readonly lookAt: (handle: VmHandle) => Promise<void>;

  // when a look last found the VM alive
  readonly readLastSeenAt: (vmID: string) => Date | null;

  // the VMs that had the thread at any look
  readonly listThreadOwners: (threadID: number) => readonly string[];

  // Call it before the list of running VMs is read, and the answer with that list. It forgets each
  // VM that is off the list, and keeps one that a start added in between.
  readonly startPass: () => (running: ReadonlySet<string>) => void;
}

export function createVMSightings(readers: SightingReaders): VMSightings {
  const sightings = new Map<string, Sighting>();

  return {
    lookAt: async (handle) => {
      const nowMs = readers.now();

      const isAlive = await readers.probeVm(handle);
      const threadIDs = await readers.threads?.readThreadIds(handle);

      const known = sightings.get(handle.vmId);

      sightings.set(handle.vmId, {
        seenAtMs: isAlive ? Math.max(nowMs, known?.seenAtMs ?? 0) : (known?.seenAtMs ?? null),
        threadIDs: new Set([...(known?.threadIDs ?? []), ...(threadIDs ?? [])]),
      });
    },
    readLastSeenAt: (vmID) => {
      const seenAtMs = sightings.get(vmID)?.seenAtMs ?? null;

      return seenAtMs === null ? null : new Date(seenAtMs);
    },
    listThreadOwners: (threadID) =>
      [...sightings].filter(([, seen]) => seen.threadIDs.has(threadID)).map(([vmID]) => vmID),
    startPass: () => {
      const before = new Set(sightings.keys());

      return (running) => {
        for (const vmID of before) {
          if (!running.has(vmID)) {
            sightings.delete(vmID);
          }
        }
      };
    },
  };
}
