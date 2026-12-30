import { createPrioritySemaphore } from '../../platform/process/priority-semaphore';
import type { HostResources } from '../../vm/host/host-resources';
import type { GrowRequest } from '../../vm/imps-contract/grow-request';
import type {
  AdmissionRequest,
  PoolCommitRequest,
  PoolSettleRequest,
} from '../../vm/imps-contract/memory-admission';
import { isHugePoolError } from '../../vm/imps-contract/ram-budget-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { PriorityRam } from '../../vm/vm-config';
import { createPoolCommitments } from './create-pool-commitments';
import type { PoolCommitments } from './create-pool-commitments';
import { makeCheckHugePool } from './make-check-huge-pool';

interface PoolImp {
  readonly id: string;
  readonly name: string;
  readonly handle: VmHandle;

  // the whole pool charge of the imp's VM
  readonly hugePagesMib: number;
  readonly isSurvivor?: boolean;
}

interface PoolClaimsDeps<Imp extends PoolImp> {
  readonly listAwake: () => Promise<Imp[]>;
  readonly host: Pick<HostResources, 'hugePages' | 'poolCap'>;

  // admitted guests on 2 MiB pages that are not awake yet, by imp
  readonly pendingHugePages: Map<string, number>;

  // the priority imps' unused pool RAM, as it stands against the given imp
  readonly readKept: (impId: string) => Promise<PriorityRam | null>;
  readonly onRefused: Parameters<typeof makeCheckHugePool>[0]['onRefused'];
  readonly reclaimPool?: ((excludeId: string) => Promise<number>) | undefined;
  readonly wait: (delayMs: number) => Promise<void>;
}

export interface PoolClaims<Imp extends PoolImp> {
  readonly commitments: PoolCommitments;

  // each awake imp at what the pool promised it, where that is less than its whole charge
  readonly listAwake: () => Promise<Imp[]>;
  readonly checkHugePool: ReturnType<typeof makeCheckHugePool>;

  readonly claimAdmission: (
    request: AdmissionRequest,
    mib: number,
    isPriority: boolean,
  ) => Promise<() => void>;
  readonly claimGrow: (request: GrowRequest, isPriority: boolean) => Promise<boolean>;

  // whether the grow of a guest raises a promise, where any other guest counts its whole charge
  readonly hasPromise: (request: GrowRequest) => boolean;

  // runs the admission of a grow, and takes its claim back unless the grow is admitted
  readonly guardGrow: (impId: string, admit: () => Promise<boolean>) => Promise<boolean>;
  readonly commitPool: (request: PoolCommitRequest, isPriority: boolean) => Promise<void>;
  readonly beginPoolReading: (vmID: string) => (request: PoolSettleRequest) => Promise<void>;
  readonly release: (vmID: string, impID?: string) => void;
  readonly transfer: (previousVMID: string, vmID: string) => void;
}

export function createPoolClaims<Imp extends PoolImp>(deps: PoolClaimsDeps<Imp>): PoolClaims<Imp> {
  // Guards each pool check with the write that claims its pages. It is apart from the admission
  // lock, which is held while impd sleeps an imp, and that sleep may claim pool pages itself.
  const lock = createPrioritySemaphore(1);
  const commitments = createPoolCommitments(deps.host.poolCap);

  const listAwake = async (): Promise<Imp[]> => {
    const listed = await deps.listAwake();

    const counts = new Map<string, number>();

    for (const vm of listed) {
      counts.set(vm.id, (counts.get(vm.id) ?? 0) + 1);
    }

    const charged: Imp[] = [];

    for (const imp of listed) {
      const cap =
        imp.isSurvivor === true || counts.get(imp.id) !== 1
          ? null
          : commitments.read(imp.handle.vmId);

      const hugePagesMib = imp.hugePagesMib > 0 ? (cap ?? imp.hugePagesMib) : 0;

      charged.push({ ...imp, hugePagesMib });
    }

    return charged;
  };

  const checkHugePool = makeCheckHugePool({
    listAwake,
    hugePages: deps.host.hugePages,
    pendingHugePages: deps.pendingHugePages,
    onRefused: deps.onRefused,
    wait: deps.wait,
  });

  const makeReadKept = (impId: string, isPriority: boolean) => (): Promise<PriorityRam | null> =>
    isPriority ? Promise.resolve(null) : deps.readKept(impId);

  return {
    commitments,
    listAwake,
    checkHugePool,
    claimAdmission: (request, mib, isPriority) =>
      lock.run(
        'foreground',
        async () => {
          const readKept = makeReadKept(request.vmId, isPriority);
          const wholeMib = request.hugePagesMib ?? 0;
          let chargeMib = mib;

          if (mib > 0) {
            await checkHugePool(request, mib, readKept);
          }

          request.signal?.throwIfAborted();

          const undoCap =
            mib < wholeMib ? commitments.claimStart(request.vmId, mib, request.id) : null;

          if (mib < wholeMib && undoCap === null) {
            await checkHugePool(request, wholeMib, readKept);

            request.signal?.throwIfAborted();
            chargeMib = wholeMib;
          }

          const previous = deps.pendingHugePages.get(request.vmId);

          if (chargeMib > 0) {
            deps.pendingHugePages.set(request.vmId, chargeMib);
          }

          return () => {
            if (previous === undefined) {
              deps.pendingHugePages.delete(request.vmId);
            } else {
              deps.pendingHugePages.set(request.vmId, previous);
            }

            undoCap?.();
          };
        },
        request.signal,
      ),

    // A short pool first takes spare memory back from idle guests on it, and sleeps none.
    claimGrow: async (request, isPriority) => {
      const pool = request.pool;

      if (pool === undefined) {
        return false;
      }

      const wantedMib = pool.baseMib + pool.toPluggedMib;

      // a probe with no name publishes no refusal
      const claim = (name: string | null): Promise<boolean> =>
        lock.run('background', async () => {
          try {
            await checkHugePool(
              { vmId: request.vmId, id: request.id, name, reserveMib: request.mib, memoryMib: 0 },
              wantedMib,
              makeReadKept(request.vmId, isPriority),
            );
          } catch (error) {
            if (!isHugePoolError(error)) {
              throw error;
            }

            return false;
          }

          return commitments.grow(request.vmId, wantedMib);
        });

      if (deps.reclaimPool === undefined) {
        return claim(request.name);
      }

      const isClaimed = await claim(null);

      if (isClaimed) {
        return true;
      }

      await deps.reclaimPool(request.id);

      return claim(request.name);
    },

    hasPromise: (request) => request.pool !== undefined && commitments.read(request.vmId) !== null,

    guardGrow: async (impId, admit) => {
      let isAdmitted = false;

      try {
        isAdmitted = await admit();
      } finally {
        if (!isAdmitted) {
          commitments.releaseGrow(impId);
        }
      }

      return isAdmitted;
    },

    commitPool: (request, isPriority) =>
      lock.run('foreground', async () => {
        const committedMib = commitments.read(request.vmId);

        // an imp with no promise counts its whole charge already
        if (committedMib === null) {
          return;
        }

        if (request.mib > committedMib) {
          await checkHugePool(
            { vmId: request.vmId, id: request.id, name: request.name, reserveMib: 0, memoryMib: 0 },
            request.mib,
            makeReadKept(request.vmId, isPriority),
          );
        }

        if (!commitments.raise(request.vmId, request.mib)) {
          throw new Error(`could not raise the huge page limit of ${request.name}`);
        }
      }),

    beginPoolReading: (vmID) => {
      const finish = commitments.beginReading(vmID);
      const before = commitments.read(vmID);

      return async (request) => {
        if (request.handle.vmId !== vmID) {
          return;
        }

        const isCapped = await deps.host.poolCap?.probeCapped(request.id, request.handle);
        const readMib = await deps.host.hugePages?.readHugetlbMib(request.handle);

        const reading = {
          baseMib: request.baseMib,
          pluggedMib: request.pluggedMib,
          requestedMib: request.requestedMib,
          heldMib: isCapped === true ? (readMib ?? null) : null,
        };

        if (before === null && commitments.read(vmID) === null && reading.heldMib !== null) {
          const mib = Math.max(
            reading.heldMib,
            reading.baseMib + Math.max(reading.pluggedMib, reading.requestedMib),
          );

          commitments.write(vmID, mib, request.id);
        } else {
          finish(reading);
        }
      };
    },

    transfer: (previousVMID, vmID) => {
      commitments.transfer(previousVMID, vmID);

      const pending = deps.pendingHugePages.get(previousVMID);

      deps.pendingHugePages.delete(previousVMID);

      if (pending !== undefined && !deps.pendingHugePages.has(vmID)) {
        deps.pendingHugePages.set(vmID, pending);
      }
    },
    release: (vmID, impID) => {
      deps.pendingHugePages.delete(vmID);

      if (commitments.isEnforced) {
        commitments.remove(vmID, impID);
      }
    },
  };
}
