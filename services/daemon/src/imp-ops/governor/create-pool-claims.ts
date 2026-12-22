import { createPrioritySemaphore } from '../../platform/process/priority-semaphore';
import type { HostResources } from '../../vm/host/host-resources';
import type { GrowRequest } from '../../vm/imps-contract/grow-request';
import type {
  AdmissionRequest,
  PoolCommitRequest,
  PoolSettleRequest,
} from '../../vm/imps-contract/ram-admission';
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
    kept: PriorityRam | null,
  ) => Promise<void>;
  readonly claimGrow: (request: GrowRequest, isPriority: boolean) => Promise<boolean>;
  readonly commitPool: (request: PoolCommitRequest, isPriority: boolean) => Promise<void>;
  readonly settlePool: (request: PoolSettleRequest) => Promise<void>;
}

export function createPoolClaims<Imp extends PoolImp>(deps: PoolClaimsDeps<Imp>): PoolClaims<Imp> {
  // Guards each pool check with the write that claims its pages. It is apart from the admission
  // lock, which is held while impd sleeps an imp, and that sleep may claim pool pages itself.
  const lock = createPrioritySemaphore(1);
  const commitments = createPoolCommitments(deps.host.poolCap);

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
    onRefused: deps.onRefused,
  });

  return {
    commitments,
    listAwake,
    checkHugePool,
    claimAdmission: (request, mib, kept) =>
      lock.run('foreground', async () => {
        await checkHugePool(request, mib, kept);

        deps.pendingHugePages.set(request.id, mib);
      }),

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
          const kept = isPriority ? null : await deps.readKept(request.id);

          try {
            await checkHugePool(
              { id: request.id, name, reserveMib: request.mib, memoryMib: 0 },
              wantedMib,
              kept,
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

    commitPool: (request, isPriority) =>
      lock.run('foreground', async () => {
        const committedMib = commitments.read(request.id);

        // an imp with no promise counts its whole charge already
        if (committedMib === null || committedMib >= request.mib) {
          return;
        }

        const kept = isPriority ? null : await deps.readKept(request.id);

        await checkHugePool(
          { id: request.id, name: request.name, reserveMib: 0, memoryMib: 0 },
          request.mib,
          kept,
        );

        if (!commitments.raise(request.id, request.mib)) {
          throw new Error(`could not raise the huge page limit of ${request.name}`);
        }
      }),

    settlePool: async (request) => {
      const readMib = await deps.host.hugePages?.readHugetlbMib(request.handle);

      const heldMib = readMib ?? 0;

      commitments.settle(request.id, {
        baseMib: request.baseMib,
        pluggedMib: request.pluggedMib,
        requestedMib: request.requestedMib,
        heldMib,
      });
    },
  };
}
