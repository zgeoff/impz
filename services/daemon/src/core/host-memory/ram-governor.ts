import type { BackgroundWork } from '@zgeoff/std';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { VM_DEADLINES } from '../../platform/process/vm-deadlines';
import type { HostResources } from '../../vm/host/host-resources';
import type { GrowRequest } from '../../vm/imps-contract/grow-request';
import { MakingRoomError } from '../../vm/imps-contract/making-room-error';
import type { AdmissionRequest, MemoryAdmission } from '../../vm/imps-contract/memory-admission';
import {
  buildImpOverBudgetError,
  buildNeededMib,
  buildOrdinaryBudgetError,
  buildRamBudgetError,
} from '../../vm/imps-contract/ram-budget-error';
import type { PriorityRam } from '../../vm/vm-config';
import type { Refused } from '../tables/refused';
import { buildBudgets, buildGuestBudgets } from './build-budgets';
import type { Budgets } from './build-budgets';
import { buildUsageTotals } from './build-usage-totals';
import type { UsageTotals } from './build-usage-totals';
import { createGovernorEvents } from './create-governor-events';
import { createMakeRoom } from './create-make-room';
import { createMemoryQueue } from './create-memory-queue';
import { createPoolClaims } from './create-pool-claims';
import type { PoolClaims } from './create-pool-claims';
import { createVmCharges } from './create-vm-charges';
import { pickEffectiveShortfall } from './pick-effective-shortfall';
import type { PoolReading } from './pick-pool-commitment';
import { pickShortfall } from './pick-shortfall';
import { pickTaskPriority } from './pick-task-priority';
import { createPriorityAdmissions } from './priority-admissions';
import { probeHugePoolRoom } from './probe-huge-pool-room';
import { readUsageSample } from './read-usage-sample';
import type { FoundCharge } from './read-vm-inventory';
import type { AwakeImp, RamUsage } from './types';

// A booting or waking imp counts as awake only once its agent answers, and its VM then shows a small
// RSS for some seconds, so its reservation counts until the measurement catches up.
const RESERVATION_TTL_MS = VM_DEADLINES.agentMs + 10_000;

export const ENFORCE_INTERVAL_MS = 5000;
export const ENFORCE_TRIGGER = 'RAM over budget';
const ORDINARY_TRIGGER = 'RAM outside the huge page pool';

export interface RamGovernor extends MemoryAdmission {
  readonly readUsage: () => Promise<RamUsage>;
  readonly isPriority: (name: string | null) => boolean;
  readonly isAdmitted: (id: string) => boolean;
  readonly raiseGrow: (vmID: string) => boolean;
  readonly admitGrow: (request: GrowRequest) => Promise<boolean>;

  // the admitted grow's plug was sent, or may have been
  readonly keepGrow: (id: string) => void;
  readonly releaseGrow: (id: string) => void;
  readonly beginPoolReading: PoolClaims<AwakeImp>['beginPoolReading'];
  readonly isPoolStale: (id: string, reading: Omit<PoolReading, 'heldMib'>) => boolean;
  readonly enforce: () => Promise<void>;
  readonly rebuild: (found: readonly FoundCharge[]) => void;
  readonly reconcileInventory: (found: readonly FoundCharge[]) => void;
  readonly follow: (before: ImpRecord | null, after: ImpRecord | null) => void;
  readonly observeAdoption: (previousVMID: string, vmID: string) => void;
  readonly stop: (reason: Error) => void;
}

export interface MemoryDeps extends Pick<
  Parameters<typeof createVmCharges>[0],
  'probeStartGone' | 'probeTemplateGone'
> {
  readonly budgetMib: number;
  readonly listAwake: () => Promise<AwakeImp[]>;
  readonly readRemovalExits?: (candidates: ReadonlyMap<string, string>) => readonly string[];

  // A guest on 2 MiB pages dies of SIGBUS on an empty pool, because Firecracker maps its memory
  // with MAP_NORESERVE, so a host with huge pages needs its pool checked.
  readonly host: Pick<
    HostResources,
    'readVmRam' | 'readResidentRam' | 'readHeadroomMib' | 'hugePages' | 'poolCap'
  >;

  // Locked host memory outside any VM, such as boot templates' pages: no sleep frees it.
  readonly readLockedMib?: () => number;
  readonly isBusy: (id: string) => boolean;
  readonly trySleep: (id: string, reason: string) => Promise<Refused | null>;
  readonly readDiskFullError?: () => Error | null;
  readonly now: () => number;

  // times the making of room, which a change of the host's clock must not cut short or stretch
  readonly monotonicNow: () => number;
  readonly events?: Pick<ImpEventLog, 'write'>;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly tryUnplug: (ids: readonly string[]) => Promise<number>;

  // unplugs spare memory from idle guests on the pool, for a grow that the pool has no room for
  readonly reclaimPool?: (excludeId: string) => Promise<number>;
  readonly priority?: PriorityRam | null;
  readonly wait: (delayMs: number) => Promise<void>;
}

interface Reservation {
  readonly mib: number;
  readonly until: number;
}

export function createRamGovernor(deps: MemoryDeps): RamGovernor {
  const admission = createMemoryQueue();

  const stopping = new AbortController();

  const observeExit = (vmID: string): void => {
    const poolOwner = charges.readPoolOwner(vmID);

    reservations.delete(vmID);
    charges.observeExit(vmID);
    admittedPriority.release(vmID);
    claims.release(vmID, poolOwner);
  };

  const requestSignal = (signal?: AbortSignal) =>
    signal === undefined ? stopping.signal : AbortSignal.any([stopping.signal, signal]);

  const reservations = new Map<
    string,
    Reservation & { readonly beforeGrow?: Reservation | null }
  >();

  const priority = deps.priority ?? null;
  const admittedPriority = createPriorityAdmissions(priority);
  const isPriorityImp = admittedPriority.isPriorityImp;

  const buildKept = (mib: number): PriorityRam | null =>
    priority === null || mib === 0 ? null : { mib, patterns: priority.patterns };

  let stuckOver = false;

  // admitted guests on 2 MiB pages that are not awake yet, by imp
  const pendingHugePages = new Map<string, number>();

  const governorEvents = createGovernorEvents(deps);

  const readBudgets = (): Budgets =>
    buildBudgets(deps.budgetMib, deps.host.hugePages?.readPool() ?? null);

  const recordAdmission = (request: AdmissionRequest, usedMib: number): void => {
    charges.recordStart(request);

    reservations.set(request.vmId, {
      mib: request.reserveMib,
      until: deps.now() + RESERVATION_TTL_MS,
    });

    admittedPriority.recordAdmission(request);
    governorEvents.emitAdmission(request, 'admitted', usedMib);
  };

  const getChargeMib = (request: AdmissionRequest): number =>
    commitments.isEnforced && request.elasticPoolMib !== undefined
      ? request.elasticPoolMib
      : (request.hugePagesMib ?? 0);

  const getReservationMib = (id: string, atMs = deps.now()): number => {
    const reservation = reservations.get(id);

    return reservation !== undefined &&
      (reservation.beforeGrow !== undefined || reservation.until >= atMs)
      ? reservation.mib
      : 0;
  };

  const charges = createVmCharges({ ...deps, getReservationMib, observeExit });

  const readKept = async (impId: string): Promise<PriorityRam | null> => {
    if (priority === null) {
      return null;
    }

    const usage = await readEffectiveUsage(impId, deps.host.readResidentRam);

    return buildKept(usage.kept.poolMib);
  };

  const claims: PoolClaims<AwakeImp> = createPoolClaims<AwakeImp>({
    listAwake: charges.list,
    host: deps.host,
    pendingHugePages,
    reclaimPool: deps.reclaimPool,
    wait: deps.wait,
    readKept,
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
    const sample = await readUsageSample({
      excludeVMID: excludeId,
      listAwake: claims.listAwake,
      readRam: (imp) => charges.readRam(imp, readVm),
      now: deps.now,
      getUnseenMaxMib: (vmID) => charges.getStartMaxMib(vmID) ?? deps.budgetMib,
      readReservations: (atMs) =>
        [...reservations.keys()].map((id) => ({
          id,
          mib: getReservationMib(id, atMs),
          isPriority: admittedPriority.isAdmittedPriority(id),
          isOnPool: pendingHugePages.has(id),
        })),
    });

    const pendingPool = [...pendingHugePages]
      .filter(([id]) => id !== excludeId)
      .map(([id, mib]) => ({ id, mib, isPriority: admittedPriority.isAdmittedPriority(id) }));

    const headroomMib = await deps.host.readHeadroomMib(sample.awake.map((imp) => imp.handle));

    const totals = buildUsageTotals({
      awake: sample.awake.map((imp) => ({
        ...imp,
        vmID: imp.handle.vmId,
        isPriority: isPriorityImp(imp),
      })),
      readings: sample.readings,
      reservations: sample.reservations,
      pendingPool,
      lockedMib: deps.readLockedMib?.() ?? 0,
      headroomMib,
      priorityMib: priority?.mib ?? 0,
      priorityOrdinaryMib: priority?.ordinaryMib ?? priority?.mib ?? 0,
    });

    return { awake: sample.awake, headroomMib, ...totals };
  };

  const makeRoom = createMakeRoom({ ...deps, readEffectiveUsage, governorEvents, isPriorityImp });

  const refreshPool = (vm: FoundCharge) => {
    if (
      vm.pages !== 'huge' ||
      vm.cappedMib === null ||
      vm.imp === null ||
      !commitments.write(vm.vmID, vm.cappedMib, vm.imp.id)
    ) {
      commitments.forget(vm.vmID);
    }
  };

  return {
    stop: stopping.abort.bind(stopping),
    rebuild: charges.rebuild.bind(null, refreshPool),
    reconcileInventory: charges.reconcile.bind(null, refreshPool),
    follow: charges.follow,
    hasGrant: charges.hasGrant,
    observeLaunch: charges.observeLaunch,
    cancelStart: (vmID) => {
      const isUnlaunched = charges.isUnlaunched(vmID);

      if (isUnlaunched) {
        observeExit(vmID);
      }

      return isUnlaunched;
    },
    observeAdoption: (previousVMID, vmID) => {
      if (previousVMID === vmID) {
        return;
      }

      charges.observeAdoption(previousVMID, vmID);

      const reservation = reservations.get(previousVMID);

      reservations.delete(previousVMID);

      if (reservation !== undefined && !reservations.has(vmID)) {
        reservations.set(vmID, reservation);
      }

      admittedPriority.transfer(previousVMID, vmID);
      claims.transfer(previousVMID, vmID);
    },
    observeSurvivor: charges.observeSurvivor,
    admit: (request) => {
      const signal = requestSignal(request.signal);

      return admission.run(
        pickTaskPriority(request),
        async () => {
          if (!charges.probeMemoryBounded()) {
            throw new ImpdError('SERVICE_UNAVAILABLE', {
              message: 'Cannot bound memory for a surviving legacy template VM',
            });
          }

          const hugePagesMib = getChargeMib(request);
          const budgets = buildGuestBudgets(readBudgets(), hugePagesMib);
          const whole = pickShortfall({ ramMib: 0, ordinaryMib: 0 }, budgets, request.memoryMib);

          if (whole.missingMib > 0) {
            const usage = await readEffectiveUsage(request.vmId);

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

          const isPriorityAdmission = admittedPriority.isPriorityRequest(request);

          const undoPool = await claims.claimAdmission(
            { ...request, signal },
            hugePagesMib,
            isPriorityAdmission,
          );

          try {
            const excludeId = request.handle === undefined ? request.vmId : null;

            const bound = await readEffectiveUsage(excludeId, deps.host.readResidentRam);

            const unlistedMib = await charges.readUnlistedMib(
              request,
              bound.byVM.has(request.vmId),
              deps.host.readVmRam,
            );

            const findReserveShortfall = (usage: UsageTotals) =>
              pickEffectiveShortfall(
                usage,
                budgets,
                Math.max(0, request.reserveMib - (usage.byVM.get(request.vmId) ?? 0), unlistedMib),
                isPriorityAdmission,
              );

            signal.throwIfAborted();

            if (findReserveShortfall(bound).missingMib <= 0) {
              recordAdmission(request, bound.effectiveMib);

              return;
            }

            const room = await makeRoom({
              excludeId,
              signal,
              protectedId: request.id,
              reason: `to make room for ${request.name ?? request.id}`,
              whenShort: request.maySleepImps === false ? 'checkOnly' : 'giveUp',
              findShortfall: findReserveShortfall,
              sparesPriority: !isPriorityAdmission,
            });

            signal.throwIfAborted();

            if (!room.hasTime()) {
              governorEvents.emitTimeout(request, room);
              throw new MakingRoomError(request.name ?? request.id);
            }

            const diskFull = room.diskFull ? (deps.readDiskFullError?.() ?? null) : null;

            if (!room.fits && diskFull !== null) {
              throw diskFull;
            }

            if (!room.fits) {
              const usage = await readEffectiveUsage(excludeId);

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

            signal.throwIfAborted();

            recordAdmission(request, room.effectiveMib);
          } catch (error) {
            undoPool();
            throw error;
          }
        },
        signal,
      );
    },

    release: observeExit,
    listChargedVMs: charges.listChargedVMs,

    commitPool: async (request) => {
      const listed = await deps.listAwake();

      const imp = listed.find((awake) => awake.handle.vmId === request.vmId);

      if (imp !== undefined) {
        await claims.commitPool(request, isPriorityImp(imp));
      }
    },

    beginPoolReading: claims.beginPoolReading,
    isPoolStale: commitments.isStale,

    admitGrow: (request) =>
      admission.run(
        'background',
        () => {
          if (!charges.probeMemoryBounded() || commitments.isGrowing(request.vmId)) {
            return Promise.resolve(false);
          }

          return claims.guardGrow(request.vmId, async () => {
            const listed = await claims.listAwake();

            const grown = listed.find((imp) => imp.handle.vmId === request.vmId);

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
            } else if (
              grown.hugePagesMib > 0 &&
              !(await probeHugePoolRoom(claims.checkHugePool, request, grown.hugePagesMib, () =>
                isPriorityGrow ? Promise.resolve(null) : readKept(request.vmId),
              ))
            ) {
              return false;
            }

            const findGrowShortfall = (usage: UsageTotals) =>
              pickEffectiveShortfall(usage, budgets, request.mib, isPriorityGrow);

            const room = await makeRoom({
              excludeId: null,
              reason: `to grow ${request.name}`,
              signal: stopping.signal,
              whenShort: 'giveUp',
              findShortfall: findGrowShortfall,
              protectedId: request.id,
              sparesPriority: !isPriorityGrow,
            });

            const usage = await readEffectiveUsage(null);

            const shortfall = findGrowShortfall(usage);

            stopping.signal.throwIfAborted();

            const fits =
              room.fits &&
              usage.awake.some((imp) => imp.handle.vmId === request.vmId) &&
              room.hasTime();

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

            const before = reservations.get(request.vmId);

            reservations.set(request.vmId, {
              mib: (usage.byVM.get(request.vmId) ?? 0) + request.mib,
              until: deps.now() + RESERVATION_TTL_MS,
              beforeGrow: before === undefined ? null : { mib: before.mib, until: before.until },
            });

            return true;
          });
        },
        stopping.signal,
      ),

    raiseGrow: commitments.raiseGrow,
    keepGrow: (vmID) => {
      commitments.keepGrow(vmID);

      const current = reservations.get(vmID);

      if (current?.beforeGrow !== undefined) {
        reservations.set(vmID, { mib: current.mib, until: current.until });
      }
    },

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

    isPriority: admittedPriority.isPriority,
    isAdmitted: (id) => charges.listOwned(id).some((vmID) => getReservationMib(vmID) > 0),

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
      admission.run(
        'background',
        async () => {
          if (!charges.probeMemoryBounded()) {
            return;
          }

          const budgets = readBudgets();

          const room = await makeRoom({
            excludeId: null,
            reason: ENFORCE_TRIGGER,
            signal: stopping.signal,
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

          if (!room.hasTime()) {
            getImpdLogger('governor').info('timed out making room for VM memory');
          } else if (room.fits) {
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
        },
        stopping.signal,
      ),
  };
}
