import { createPrioritySemaphore } from '../../platform/process/priority-semaphore';
import type { HostResources } from '../../vm/host/host-resources';
import type { GrowRequest } from '../../vm/imps-contract/grow-request';
import type {
  AdmissionRequest,
  PoolCommitRequest,
  PoolHoldRequest,
  PoolSettleRequest,
} from '../../vm/imps-contract/ram-admission';
import { isHugePoolError } from '../../vm/imps-contract/ram-budget-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { PriorityRam } from '../../vm/vm-config';
import { createPoolCommitments } from './create-pool-commitments';
import type { PoolCommitments } from './create-pool-commitments';
import { makeCheckHugePool } from './make-check-huge-pool';
import type { PoolSurvivor } from './make-check-huge-pool';

interface PoolImp {
  readonly id: string;
  readonly name: string;
  readonly handle: VmHandle;

  // the whole pool charge of the imp's VM
  readonly hugePagesMib: number;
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
  readonly wait?: ((delayMs: number) => Promise<void>) | undefined;
}

export interface PoolClaims<Imp extends PoolImp> {
  readonly commitments: PoolCommitments;

  // each awake imp at what the pool promised it, where that is less than its whole charge
  readonly listAwake: () => Promise<Imp[]>;
  readonly checkHugePool: ReturnType<typeof makeCheckHugePool>;

  // checks the pool for an admission and claims its pages as one
  readonly claimAdmission: (
    request: AdmissionRequest,
    mib: number,
    isPriority: boolean,
  ) => Promise<void>;

  // caps an admitted VM at its charge, and returns the pool MiB it is charged
  readonly capAdmission: (request: AdmissionRequest, isPriority: boolean) => Promise<number>;
  readonly claimGrow: (request: GrowRequest, isPriority: boolean) => Promise<boolean>;

  // whether the grow of a guest raises a promise, where any other guest counts its whole charge
  readonly hasPromise: (request: GrowRequest) => boolean;

  // runs the admission of a grow, and takes its claim back unless the grow is admitted
  readonly guardGrow: (impId: string, admit: () => Promise<boolean>) => Promise<boolean>;
  readonly commitPool: (request: PoolCommitRequest, isPriority: boolean) => Promise<void>;
  readonly settlePool: (request: PoolSettleRequest) => Promise<void>;
  readonly holdPool: (request: PoolHoldRequest) => boolean;
  readonly release: (impId: string) => void;
}

export function createPoolClaims<Imp extends PoolImp>(deps: PoolClaimsDeps<Imp>): PoolClaims<Imp> {
  // Guards each pool check with the write that claims its pages. It is apart from the admission
  // lock, which is held while impd sleeps an imp, and that sleep may claim pool pages itself.
  const lock = createPrioritySemaphore(1);
  const commitments = createPoolCommitments(deps.host.poolCap);

  const survivors = new Map<string, PoolSurvivor>();

  const applyCommitment = (imp: Imp): Imp => ({
    ...imp,
    hugePagesMib: imp.hugePagesMib > 0 ? (commitments.read(imp.id) ?? imp.hugePagesMib) : 0,
  });

  const listAwake = async (): Promise<Imp[]> => {
    const listed = await deps.listAwake();

    return listed.map((imp) => applyCommitment(imp));
  };

  const checkHugePool = makeCheckHugePool({
    listAwake,
    hugePages: deps.host.hugePages,
    pendingHugePages: deps.pendingHugePages,
    survivors,
    onRefused: deps.onRefused,
    wait: deps.wait,
  });

  const makeReadKept = (impId: string, isPriority: boolean) => (): Promise<PriorityRam | null> =>
    isPriority ? Promise.resolve(null) : deps.readKept(impId);

  const claimAdmission: PoolClaims<Imp>['claimAdmission'] = (request, mib, isPriority) =>
    lock.run('foreground', async () => {
      await checkHugePool(request, mib, makeReadKept(request.id, isPriority));

      deps.pendingHugePages.set(request.id, mib);
    });

  return {
    commitments,
    listAwake,
    checkHugePool,
    claimAdmission,
    capAdmission: async (request, isPriority) => {
      const wholeMib = request.hugePagesMib ?? 0;

      if (!commitments.isEnforced) {
        return wholeMib;
      }

      if (request.elasticPoolMib === undefined) {
        commitments.remove(request.id);

        return wholeMib;
      }

      if (commitments.write(request.id, request.elasticPoolMib)) {
        return request.elasticPoolMib;
      }

      // a VM that could not be capped may touch all of its region, so the pool must hold that
      await claimAdmission(request, wholeMib, isPriority);

      return wholeMib;
    },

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
              { id: request.id, name, reserveMib: request.mib, memoryMib: 0 },
              wantedMib,
              makeReadKept(request.id, isPriority),
            );
          } catch (error) {
            if (!isHugePoolError(error)) {
              throw error;
            }

            return false;
          }

          return commitments.grow(request.id, wantedMib);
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

    hasPromise: (request) => request.pool !== undefined && commitments.read(request.id) !== null,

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
        const committedMib = commitments.read(request.id);

        // an imp with no promise counts its whole charge already
        if (committedMib === null || committedMib >= request.mib) {
          return;
        }

        await checkHugePool(
          { id: request.id, name: request.name, reserveMib: 0, memoryMib: 0 },
          request.mib,
          makeReadKept(request.id, isPriority),
        );

        if (!commitments.raise(request.id, request.mib)) {
          throw new Error(`could not raise the huge page limit of ${request.name}`);
        }
      }),

    settlePool: async (request) => {
      const isCapped = await deps.host.poolCap?.probeCapped(request.id, request.handle);
      const readMib = await deps.host.hugePages?.readHugetlbMib(request.handle);

      commitments.settle(request.id, {
        baseMib: request.baseMib,
        pluggedMib: request.pluggedMib,
        requestedMib: request.requestedMib,
        heldMib: isCapped === true ? (readMib ?? null) : null,
      });
    },

    holdPool: (request) => {
      const mib = commitments.read(request.id) ?? request.wholeMib;

      if (mib === null) {
        return false;
      }

      survivors.set(request.id, {
        id: request.id,
        handle: request.handle ?? undefined,
        hugePagesMib: mib,
      });

      return true;
    },
    release: (impId) => {
      deps.pendingHugePages.delete(impId);
      survivors.delete(impId);

      if (commitments.isEnforced) {
        commitments.remove(impId);
      }
    },
  };
}
