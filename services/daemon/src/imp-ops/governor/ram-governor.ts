import type { BackgroundWork } from '@zgeoff/std';
import type { LockFreeSleep } from '../../imps/imps/lock-free-sleep';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createPrioritySemaphore } from '../../platform/process/priority-semaphore';
import { VM_DEADLINES } from '../../platform/process/vm-deadlines';
import type { HostResources } from '../../vm/host/host-resources';
import type { GrowRequest } from '../../vm/imps-contract/grow-request';
import type { AdmissionRequest, RamAdmission } from '../../vm/imps-contract/ram-admission';
import {
  buildImpOverBudgetError,
  buildNeededMib,
  buildOrdinaryBudgetError,
  buildRamBudgetError,
} from '../../vm/imps-contract/ram-budget-error';
import type { PriorityRam } from '../../vm/vm-config';
import { buildBudgets, buildGuestBudgets } from './build-budgets';
import type { Budgets } from './build-budgets';
import { buildUsageTotals } from './build-usage-totals';
import type { UsageTotals } from './build-usage-totals';
import { collectProtectedImps } from './collect-protected-imps';
import { createGovernorEvents } from './create-governor-events';
import { createPoolClaims } from './create-pool-claims';
import type { PoolClaims } from './create-pool-claims';
import { pickEffectiveShortfall } from './pick-effective-shortfall';
import type { PoolReading } from './pick-pool-commitment';
import { pickShortfall } from './pick-shortfall';
import type { Shortfall } from './pick-shortfall';
import { pickSleepVictims } from './pick-sleep-victims';
import { pickTaskPriority } from './pick-task-priority';
import { createPriorityAdmissions } from './priority-admissions';
import { probeHugePoolRoom } from './probe-huge-pool-room';
import type { AwakeImp, MakeRoomOptions, RamUsage, RoomOutcome } from './types';

// A booting or waking imp counts as awake only once its agent answers, and its VM then shows a small
// RSS for some seconds, so its reservation counts until the measurement catches up.
const RESERVATION_TTL_MS = VM_DEADLINES.agentMs + 10_000;

export const ENFORCE_INTERVAL_MS = 5000;
export const ENFORCE_TRIGGER = 'RAM over budget';
const ORDINARY_TRIGGER = 'RAM outside the huge page pool';

export interface RamGovernor extends RamAdmission {
  readonly readUsage: () => Promise<RamUsage>;
  readonly isPriority: (name: string | null) => boolean;
  readonly isAdmitted: (id: string) => boolean;
  readonly admitGrow: (request: GrowRequest) => Promise<boolean>;

  // the admitted grow's plug was sent, or may have been
  readonly keepGrow: (id: string) => void;
  readonly releaseGrow: (id: string) => void;
  readonly isPoolStale: (id: string, reading: Omit<PoolReading, 'heldMib'>) => boolean;
  readonly enforce: () => Promise<void>;
}

export interface RamGovernorDeps {
  readonly budgetMib: number;
  readonly listAwake: () => Promise<AwakeImp[]>;

  // A guest on 2 MiB pages dies of SIGBUS on an empty pool, because Firecracker maps its memory
  // with MAP_NORESERVE, so a host with huge pages needs its pool checked.
  readonly host: Pick<
    HostResources,
    'readVmRam' | 'readResidentRam' | 'readHeadroomMib' | 'hugePages' | 'poolCap'
  >;

  // Locked host memory outside any VM, such as boot templates' pages: no sleep frees it.
  readonly readLockedMib?: () => number;
  readonly isBusy: (id: string) => boolean;
  readonly trySleepImp: LockFreeSleep;
  readonly readDiskFullError?: () => Error | null;
  readonly now: () => number;
  readonly events?: Pick<ImpEventLog, 'write'>;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly reclaim?: (excludeId: string | null) => Promise<number>;

  // unplugs spare memory from idle guests on the pool, for a grow that the pool has no room for
  readonly reclaimPool?: (excludeId: string) => Promise<number>;
  readonly priority?: PriorityRam | null;
}

interface Reservation {
  readonly mib: number;
  readonly until: number;
}

export function createRamGovernor(deps: RamGovernorDeps): RamGovernor {
  const admission = createPrioritySemaphore(1);

  const reservations = new Map<
    string,
    Reservation & { readonly beforeGrow?: Reservation | null }
  >();

  const now = deps.now;
  const priority = deps.priority ?? null;
  const admittedPriority = createPriorityAdmissions(priority);
  const isPriority = admittedPriority.isPriority;
  const isPriorityImp = admittedPriority.isPriorityImp;

  const buildKept = (mib: number): PriorityRam | null =>
    priority === null || mib === 0 ? null : { mib, patterns: priority.patterns };

  let stuckOver = false;

  // admitted guests on 2 MiB pages that are not awake yet, by imp
  const pendingHugePages = new Map<string, number>();

  const governorEvents = createGovernorEvents({
    budgetMib: deps.budgetMib,
    now,
    events: deps.events,
    background: deps.background,
  });

  const readBudgets = (): Budgets =>
    buildBudgets(deps.budgetMib, deps.host.hugePages?.readPool() ?? null);

  const recordAdmission = async (
    request: AdmissionRequest,
    usedMib: number,
    isPriorityAdmission: boolean,
  ): Promise<void> => {
    const hugePagesMib = await claims.capAdmission(request, isPriorityAdmission);

    reservations.set(request.id, {
      mib: request.reserveMib,
      until: now() + RESERVATION_TTL_MS,
    });

    if (hugePagesMib > 0) {
      pendingHugePages.set(request.id, hugePagesMib);
    }

    admittedPriority.recordAdmission(request);
    governorEvents.emitAdmission(request, 'admitted', usedMib);
  };

  const getChargeMib = (request: AdmissionRequest): number =>
    commitments.isEnforced && request.elasticPoolMib !== undefined
      ? request.elasticPoolMib
      : (request.hugePagesMib ?? 0);

  const getReservationMib = (id: string): number => {
    const reservation = reservations.get(id);

    if (reservation === undefined) {
      return 0;
    }

    if (reservation.until < now()) {
      reservations.delete(id);

      return 0;
    }

    return reservation.mib;
  };

  const claims: PoolClaims<AwakeImp> = createPoolClaims<AwakeImp>({
    listAwake: deps.listAwake,
    host: deps.host,
    pendingHugePages,
    reclaimPool: deps.reclaimPool,
    readKept: async (impId): Promise<PriorityRam | null> => {
      if (priority === null) {
        return null;
      }

      const usage = await readEffectiveUsage(impId, deps.host.readResidentRam);

      return buildKept(usage.kept.poolMib);
    },
    onRefused: (refusal) => {
      governorEvents.emitDecision({
        decision: 'refused',
        trigger: 'huge page pool',
        protectedCount: 0,
        ...refusal,
      });
    },
  });

  const commitments = claims.commitments;

  const readEffectiveUsage = async (
    excludeId: string | null,
    readVm: HostResources['readVmRam'] = deps.host.readVmRam,
  ) => {
    const listed = await claims.listAwake();

    const awake = listed.filter((imp) => imp.id !== excludeId);
    const lockedMib = deps.readLockedMib?.() ?? 0;

    const readings = await Promise.all(awake.map((imp) => readVm(imp.handle)));

    const live = [...reservations.keys()]
      .filter((id) => id !== excludeId)
      .map((id) => ({
        id,
        mib: getReservationMib(id),
        isPriority: admittedPriority.isAdmittedPriority(id),
        isOnPool: pendingHugePages.has(id),
      }));

    const pendingPool = [...pendingHugePages]
      .filter(([id]) => id !== excludeId)
      .map(([id, mib]) => ({ id, mib, isPriority: admittedPriority.isAdmittedPriority(id) }));

    const headroomMib = await deps.host.readHeadroomMib(awake.map((imp) => imp.handle));

    const totals = buildUsageTotals({
      awake: awake.map((imp) => ({ ...imp, isPriority: isPriorityImp(imp) })),
      readings,
      reservations: live,
      pendingPool,
      lockedMib,
      headroomMib,
      priorityMib: priority?.mib ?? 0,
      priorityOrdinaryMib: priority?.ordinaryMib ?? priority?.mib ?? 0,
    });

    return { awake, headroomMib, ...totals };
  };

  const readFreeRoom = async (
    excludeId: string,
    findShortfall: (usage: UsageTotals) => Shortfall,
  ): Promise<RoomOutcome> => {
    const usage = await readEffectiveUsage(excludeId);

    const missingMib = findShortfall(usage).missingMib;

    return {
      fits: missingMib <= 0,
      slept: 0,
      diskFull: false,
      missingMib,
      effectiveMib: usage.effectiveMib,
      protected: [],
    };
  };

  const makeRoom = async (options: MakeRoomOptions): Promise<RoomOutcome> => {
    const excludeId = options.excludeId;
    const reason = options.reason;
    const protectedId = options.protectedId ?? null;
    const pinned = protectedId === null ? [] : [protectedId];

    const passed = new Set<string>(pinned);

    const reclaim = { isDone: false };
    let slept = 0;
    let diskFull = false;

    for (;;) {
      const usage = await readEffectiveUsage(excludeId);

      const shortfall = options.findShortfall(usage);
      const missingMib = shortfall.missingMib;

      // sleeping a guest on 2 MiB pages frees its pool pages, and next to nothing outside the pool
      const isOrdinary = shortfall.budget === 'ordinary';

      const sleepable = usage.awake
        .filter((imp) => !isOrdinary || imp.hugePagesMib === 0)
        .filter((imp) => !options.sparesPriority || !isPriorityImp(imp));

      if (missingMib <= 0) {
        return {
          fits: true,
          slept,
          diskFull,
          missingMib,
          effectiveMib: usage.effectiveMib,
          protected: [],
        };
      }

      if (!reclaim.isDone && deps.reclaim !== undefined) {
        reclaim.isDone = true;

        const freedMib = await deps.reclaim(excludeId ?? protectedId);

        if (freedMib > 0) {
          getImpdLogger('governor').info('unplugged {freedMib} MiB from idle imps ({reason})', {
            freedMib: String(freedMib),
            reason,
          });
        }

        continue;
      }

      const time = now();

      const candidates = sleepable.map((imp) => ({
        id: imp.id,
        name: imp.name,
        attributes: imp.attributes,
        ramMib: usage.byImp.get(imp.id) ?? 0,
        lastActiveAt: imp.lastActiveAt,
        held: imp.holdUntil !== null && imp.holdUntil > time,
        busy: deps.isBusy(imp.id) || passed.has(imp.id),
      }));

      const picked = pickSleepVictims(candidates, missingMib);
      const [victim] = picked.victims;

      if (victim === undefined || (!picked.enough && options.whenShort === 'giveUp')) {
        return {
          fits: false,
          slept,
          diskFull,
          missingMib,
          effectiveMib: usage.effectiveMib,
          protected: collectProtectedImps(candidates, protectedId),
        };
      }

      const outcome = await deps.trySleepImp(victim.id, reason, { by: 'governor' });

      if (outcome === 'slept') {
        reservations.delete(victim.id);

        slept += 1;

        governorEvents.emitDecision({
          decision: 'slept',
          impId: victim.id,
          name: victim.name,
          trigger: reason,
          usedMib: usage.effectiveMib,
        });
      } else {
        passed.add(victim.id);

        diskFull ||= outcome === 'diskFull';
      }
    }
  };

  return {
    admit: (request) =>
      admission.run(pickTaskPriority(request), async () => {
        const hugePagesMib = getChargeMib(request);
        const budgets = buildGuestBudgets(readBudgets(), hugePagesMib);
        const whole = pickShortfall({ ramMib: 0, ordinaryMib: 0 }, budgets, request.memoryMib);

        if (whole.missingMib > 0) {
          const usage = await readEffectiveUsage(request.id);

          const isOrdinary = whole.budget === 'ordinary';
          const usedMib = isOrdinary ? usage.ordinaryEffectiveMib : usage.effectiveMib;

          governorEvents.emitAdmission(request, 'refused', usedMib, {
            neededMib: buildNeededMib(usedMib, request.memoryMib, whole.budgetMib),
            protectedCount: 0,
            ...(isOrdinary && { trigger: ORDINARY_TRIGGER }),
          });

          throw buildImpOverBudgetError(whole.budget, {
            budgetMib: whole.budgetMib,
            usedMib,
            requestedMib: request.memoryMib,
          });
        }

        const bound = await readEffectiveUsage(request.id, deps.host.readResidentRam);

        const isPriorityAdmission = admittedPriority.isPriorityRequest(request);
        const claimed = pendingHugePages.get(request.id);

        if (hugePagesMib > 0) {
          await claims.claimAdmission(request, hugePagesMib, isPriorityAdmission);
        }

        // a refusal for RAM gives the pool pages back
        const removeClaim = (): void => {
          if (claimed === undefined) {
            pendingHugePages.delete(request.id);
          } else {
            pendingHugePages.set(request.id, claimed);
          }
        };

        const recordClaimed = async (usedMib: number): Promise<void> => {
          try {
            await recordAdmission(request, usedMib, isPriorityAdmission);
          } catch (error) {
            removeClaim();
            throw error;
          }
        };

        const findReserveShortfall = (usage: UsageTotals) =>
          pickEffectiveShortfall(usage, budgets, request.reserveMib, isPriorityAdmission);

        if (findReserveShortfall(bound).missingMib <= 0) {
          await recordClaimed(bound.effectiveMib);

          return;
        }

        const room =
          request.maySleepImps === false
            ? await readFreeRoom(request.id, findReserveShortfall)
            : await makeRoom({
                excludeId: request.id,
                reason: `to make room for ${request.name ?? request.id}`,
                whenShort: 'giveUp',
                findShortfall: findReserveShortfall,
                sparesPriority: !isPriorityAdmission,
              });

        const diskFull = room.diskFull ? (deps.readDiskFullError?.() ?? null) : null;

        if (!room.fits) {
          removeClaim();
        }

        if (!room.fits && diskFull !== null) {
          throw diskFull;
        }

        if (!room.fits) {
          const usage = await readEffectiveUsage(request.id);

          const shortfall = findReserveShortfall(usage);
          const isOrdinary = shortfall.budget === 'ordinary';
          const kept = buildKept(shortfall.keptMib);

          governorEvents.emitAdmission(request, 'refused', shortfall.usedMib, {
            neededMib: Math.max(0, shortfall.missingMib),
            protectedCount: room.protected.length,
            ...(isOrdinary && { trigger: ORDINARY_TRIGGER }),
          });

          const refusal = {
            budgetMib: shortfall.budgetMib,
            usedMib: shortfall.usedMib,
            requestedMib: request.reserveMib,
            protected: room.protected,
            ...(kept !== null && { kept }),
          };

          throw isOrdinary ? buildOrdinaryBudgetError(refusal) : buildRamBudgetError(refusal);
        }

        await recordClaimed(room.effectiveMib);
      }),

    release: (id) => {
      reservations.delete(id);
      admittedPriority.release(id);
      claims.release(id);
    },

    holdPool: claims.holdPool,

    commitPool: async (request) => {
      const listed = await deps.listAwake();

      const imp = listed.find((awake) => awake.id === request.id);

      if (imp !== undefined) {
        await claims.commitPool(request, isPriorityImp(imp));
      }
    },

    settlePool: claims.settlePool,
    isPoolStale: commitments.isStale,

    admitGrow: (request) =>
      admission.run('background', () =>
        claims.guardGrow(request.id, async () => {
          const listed = await claims.listAwake();

          const grown = listed.find((imp) => imp.id === request.id);

          if (grown === undefined) {
            return false;
          }

          const budgets = buildGuestBudgets(readBudgets(), grown.hugePagesMib);
          const isPriorityGrow = isPriorityImp(request);
          const isCommitted = grown.hugePagesMib > 0 && claims.hasPromise(request);

          if (isCommitted) {
            const isClaimed = await claims.claimGrow(request, isPriorityGrow);

            if (!isClaimed) {
              return false;
            }
          } else if (grown.hugePagesMib > 0) {
            const pool = await readEffectiveUsage(request.id, deps.host.readResidentRam);

            const kept = isPriorityGrow ? null : buildKept(pool.kept.poolMib);
            const readKept = (): Promise<PriorityRam | null> => Promise.resolve(kept);

            if (
              !(await probeHugePoolRoom(
                claims.checkHugePool,
                request,
                grown.hugePagesMib,
                readKept,
              ))
            ) {
              return false;
            }
          }

          const findGrowShortfall = (usage: UsageTotals) =>
            pickEffectiveShortfall(usage, budgets, request.mib, isPriorityGrow);

          const room = await makeRoom({
            excludeId: null,
            reason: `to grow ${request.name}`,
            whenShort: 'giveUp',
            findShortfall: findGrowShortfall,
            protectedId: request.id,
            sparesPriority: !isPriorityGrow,
          });

          const usage = await readEffectiveUsage(null);

          const shortfall = findGrowShortfall(usage);
          const fits = room.fits && usage.awake.some((imp) => imp.id === request.id);

          governorEvents.emitDecision({
            decision: fits ? 'admitted' : 'refused',
            impId: request.id,
            name: request.name,
            trigger: 'grow',
            usedMib: shortfall.usedMib,
            reserveMib: request.mib,
            ...(!fits && {
              neededMib: Math.max(0, shortfall.missingMib),
              protectedCount: room.protected.length,
            }),
          });

          if (!fits) {
            return false;
          }

          const before = reservations.get(request.id);

          reservations.set(request.id, {
            mib: (usage.byImp.get(request.id) ?? 0) + request.mib,
            until: now() + RESERVATION_TTL_MS,
            beforeGrow: before === undefined ? null : { mib: before.mib, until: before.until },
          });

          return true;
        }),
      ),

    keepGrow: commitments.keepGrow,

    releaseGrow: (id) => {
      commitments.releaseGrow(id);

      const reservation = reservations.get(id);

      if (reservation?.beforeGrow === undefined) {
        return;
      }

      if (reservation.beforeGrow === null) {
        reservations.delete(id);
      } else {
        reservations.set(id, reservation.beforeGrow);
      }
    },

    isPriority,
    isAdmitted: (id) => getReservationMib(id) > 0,

    readUsage: async () => {
      const usage = await readEffectiveUsage(null);

      return {
        usedMib: usage.usedMib,
        reservedMib: usage.effectiveMib - usage.usedMib - usage.headroomMib,
        headroomMib: usage.headroomMib,
        priorityKeptMib: usage.kept.ramMib,
      };
    },

    enforce: () =>
      admission.run('background', async () => {
        const budgets = readBudgets();

        const room = await makeRoom({
          excludeId: null,
          reason: ENFORCE_TRIGGER,
          whenShort: 'sleepAll',
          findShortfall: (usage) =>
            pickShortfall(
              { ramMib: usage.usedMib, ordinaryMib: usage.ordinaryUsedMib },
              budgets,
              0,
            ),
          sparesPriority: false,
        });

        const over = `over budget by ${String(room.missingMib)} MiB`;

        if (room.fits) {
          stuckOver = false;
        } else if (room.slept > 0) {
          getImpdLogger('governor').info('slept {slept}, RAM still {over}', {
            slept: String(room.slept),
            over,
          });

          stuckOver = true;
        } else if (!stuckOver) {
          getImpdLogger('governor').info('RAM {over} and no idle imp left to sleep', { over });

          stuckOver = true;
        }
      }),
  };
}
