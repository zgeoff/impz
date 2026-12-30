import type { BackgroundWork } from '@zgeoff/std';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HostResources } from '../../vm/host/host-resources';
import type { GrowRequest } from '../../vm/imps-contract/grow-request';
import { MakingRoomError } from '../../vm/imps-contract/making-room-error';
import type { AdmissionRequest, MemoryAdmission } from '../../vm/imps-contract/memory-admission';
import { buildNeededMib } from '../../vm/imps-contract/ram-budget-error';
import type { PriorityRam } from '../../vm/vm-config';
import type { Refused } from '../tables/refused';
import { buildBudgets, buildGuestBudgets } from './build-budgets';
import type { Budgets } from './build-budgets';
import { buildStartAdmission } from './build-start-admission';
import { buildUsageTotals } from './build-usage-totals';
import type { UsageTotals } from './build-usage-totals';
import { createGovernorEvents } from './create-governor-events';
import { createMakeRoom } from './create-make-room';
import { createMemoryQueue } from './create-memory-queue';
import { createPoolClaims } from './create-pool-claims';
import type { PoolClaims } from './create-pool-claims';
import { createVmCharges } from './create-vm-charges';
import { createVmReservations } from './create-vm-reservations';
import { pickEffectiveShortfall } from './pick-effective-shortfall';
import { pickMemoryFit } from './pick-memory-fit';
import type { HostUsageInput } from './pick-memory-fit';
import type { PoolReading } from './pick-pool-commitment';
import { pickShortfall } from './pick-shortfall';
import { pickTaskPriority } from './pick-task-priority';
import { createPriorityAdmissions } from './priority-admissions';
import { probeHugePoolRoom } from './probe-huge-pool-room';
import { readUsageSample } from './read-usage-sample';
import type { FoundCharge } from './read-vm-inventory';
import type { AwakeImp, RamUsage } from './types';

export const ENFORCE_INTERVAL_MS = 5000;
export const ENFORCE_TRIGGER = 'RAM over budget';
const ORDINARY_TRIGGER = 'RAM outside the huge page pool';

// stands for the VM of an imp that doesn't exist, which no charge or reading is under
const FIT_ID = 'fit';

type FitRequest = Pick<
  AdmissionRequest,
  'priorityName' | 'reserveMib' | 'memoryMib' | 'hugePagesMib' | 'elasticPoolMib'
>;

export type MemoryFit = 'now' | 'after-sleep';

export interface RamGovernor extends MemoryAdmission {
  // whether a new imp's start would be granted now, and throws what the grant would refuse with; it
  // reserves nothing and sleeps no imp
  readonly readFit: (request: FitRequest) => Promise<MemoryFit>;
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

export function createRamGovernor(deps: MemoryDeps): RamGovernor {
  const admission = createMemoryQueue();

  const stopping = new AbortController();

  const observeExit = (vmID: string): void => {
    const poolOwner = charges.readPoolOwner(vmID);

    reservations.release(vmID);
    charges.observeExit(vmID);
    admittedPriority.release(vmID);
    claims.release(vmID, poolOwner);
  };

  const requestSignal = (signal?: AbortSignal) =>
    signal === undefined ? stopping.signal : AbortSignal.any([stopping.signal, signal]);

  const reservations = createVmReservations(deps.now);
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
    reservations.recordStart(request);
    admittedPriority.recordAdmission(request);
    governorEvents.emitAdmission(request, 'admitted', usedMib);
  };

  const getChargeMib = (request: AdmissionRequest): number =>
    commitments.isEnforced && request.elasticPoolMib !== undefined
      ? request.elasticPoolMib
      : (request.hugePagesMib ?? 0);

  const charges = createVmCharges({
    ...deps,
    getReservationMib: reservations.getMib,
    observeExit,
  });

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

  const readUsageInput = async (
    excludeId: string | null,
    readVm: HostResources['readVmRam'],
  ): Promise<HostUsageInput> => {
    const sample = await readUsageSample({
      excludeVMID: excludeId,
      listAwake: claims.listAwake,
      readRam: (imp) => charges.readRam(imp, readVm),
      now: deps.now,
      getUnseenMaxMib: (vmID) => charges.getStartMaxMib(vmID) ?? deps.budgetMib,
      readReservations: (atMs) =>
        reservations.listVMs().map((id) => ({
          id,
          mib: reservations.getMib(id, atMs),
          isPriority: admittedPriority.isAdmittedPriority(id),
          isOnPool: pendingHugePages.has(id),
        })),
    });

    const pendingPool = [...pendingHugePages]
      .filter(([id]) => id !== excludeId)
      .map(([id, mib]) => ({ id, mib, isPriority: admittedPriority.isAdmittedPriority(id) }));

    const headroomMib = await deps.host.readHeadroomMib(sample.awake.map((imp) => imp.handle));

    return {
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
    };
  };

  const readEffectiveUsage = async (
    excludeId: string | null,
    readVm: HostResources['readVmRam'] = deps.host.readVmRam,
  ) => {
    const input = await readUsageInput(excludeId, readVm);

    return { awake: input.awake, headroomMib: input.headroomMib, ...buildUsageTotals(input) };
  };

  const makeRoom = createMakeRoom({ ...deps, readEffectiveUsage, governorEvents, isPriorityImp });

  const prepareStart = (request: AdmissionRequest) => {
    if (!charges.probeMemoryBounded()) {
      throw new ImpdError('SERVICE_UNAVAILABLE', {
        message: 'Cannot bound memory for a surviving legacy template VM',
      });
    }

    const hugePagesMib = getChargeMib(request);
    const isPriorityStart = admittedPriority.isPriorityRequest(request);
    const budgets = buildGuestBudgets(readBudgets(), hugePagesMib);

    return {
      ...buildStartAdmission(budgets, request, isPriorityStart),
      hugePagesMib,
      isPriority: isPriorityStart,
    };
  };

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
    observeLaunch: (vmID) => {
      charges.observeLaunch(vmID);
      reservations.observeLaunch(vmID);
    },
    endStart: (vmID) => {
      const isEnded = charges.probeStartEnded(vmID);

      if (isEnded) {
        observeExit(vmID);
      }

      return isEnded;
    },
    observeAdoption: (previousVMID, vmID) => {
      if (previousVMID === vmID) {
        return;
      }

      charges.observeAdoption(previousVMID, vmID);
      reservations.transfer(previousVMID, vmID);
      admittedPriority.transfer(previousVMID, vmID);
      claims.transfer(previousVMID, vmID);
    },
    observeSurvivor: charges.observeSurvivor,
    admit: (request) => {
      const signal = requestSignal(request.signal);

      return admission.run(
        pickTaskPriority(request),
        async () => {
          const start = prepareStart(request);

          if (start.limit.missingMib > 0) {
            const usage = await readEffectiveUsage(request.vmId);

            const isOrdinary = start.limit.budget === 'ordinary';
            const usedMib = isOrdinary ? usage.ordinaryEffectiveMib : usage.effectiveMib;

            governorEvents.emitAdmission(request, 'refused', usedMib, {
              neededMib: buildNeededMib(usedMib, request.memoryMib, start.limit.budgetMib),
              protectedCount: 0,
              ...(isOrdinary && { trigger: ORDINARY_TRIGGER }),
            });

            throw start.buildLimitError(usage);
          }

          const undoPool = await claims.claimAdmission(
            { ...request, signal },
            start.hugePagesMib,
            start.isPriority,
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
              start.findShortfall(usage, unlistedMib);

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
              sparesPriority: !start.isPriority,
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

              governorEvents.emitAdmission(request, 'refused', shortfall.usedMib, {
                neededMib: Math.max(0, shortfall.missingMib),
                protectedCount: room.protected.length,
                ...(shortfall.budget === 'ordinary' && { trigger: ORDINARY_TRIGGER }),
              });

              throw start.buildRoomError(shortfall, room.protected, buildKept(shortfall.keptMib));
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

    // Runs outside the queue of admissions, so an answer never waits for an imp that falls asleep.
    readFit: async (asked) => {
      const request = { ...asked, vmId: FIT_ID, id: FIT_ID, name: null };
      const start = prepareStart(request);

      if (start.limit.missingMib > 0) {
        const usage = await readEffectiveUsage(null);

        throw start.buildLimitError(usage);
      }

      if (start.hugePagesMib > 0) {
        await claims.checkHugePool(request, start.hugePagesMib, () =>
          start.isPriority ? Promise.resolve(null) : readKept(FIT_ID),
        );
      }

      const input = await readUsageInput(null, deps.host.readVmRam);

      const picked = pickMemoryFit(input, start, {
        nowMs: deps.now(),
        sparesPriority: !start.isPriority,
        isPriorityImp,
        isBusy: deps.isBusy,
      });

      if (picked.kind === 'short') {
        const kept = buildKept(picked.shortfall.keptMib);

        throw start.buildRoomError(picked.shortfall, picked.protected, kept);
      }

      return picked.kind;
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
            const isPriorityGrow = isPriorityImp(grown);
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

            reservations.recordGrow(
              request.vmId,
              (usage.byVM.get(request.vmId) ?? 0) + request.mib,
            );

            return true;
          });
        },
        stopping.signal,
      ),

    raiseGrow: commitments.raiseGrow,
    keepGrow: (vmID) => {
      commitments.keepGrow(vmID);
      reservations.keepGrow(vmID);
    },

    releaseGrow: (vmID) => {
      commitments.releaseGrow(vmID);
      reservations.releaseGrow(vmID);
    },

    isPriority: admittedPriority.isPriority,
    isAdmitted: (id) => charges.listOwned(id).some((vmID) => reservations.getMib(vmID) > 0),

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
