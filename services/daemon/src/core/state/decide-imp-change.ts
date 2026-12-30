import { match } from 'ts-pattern';
import type { ImpRecord } from '../../platform/db/list-imps';
import { KERNEL_OOPS_TRIGGER, OOM_KILL_TRIGGER } from './constants';
import { requireTransition } from './require-transition';
import type { ImpDiskStatus, ImpFact, ImpStateChange, KernelFault } from './types';

export function decideImpChange(
  imp: Pick<ImpRecord, 'state' | 'vmId'> &
    Partial<Pick<ImpRecord, 'awakeSince' | 'oopsBootId' | 'hasOopsHold'> & ImpDiskStatus>,
  fact:
    | ImpFact
    | { readonly kind: 'rebooted'; readonly observed: Pick<ImpRecord, 'state' | 'vmId'> },
): ImpStateChange | null {
  if (
    'expected' in fact &&
    (fact.expected.state !== imp.state || fact.expected.vmId !== imp.vmId)
  ) {
    return null;
  }

  const change = match(fact)
    .returnType<ImpStateChange | null>()
    .with({ kind: 'disk-written' }, (written) => {
      const canRecordSurvivor = imp.state === 'error' && written.disk !== undefined;
      const expected = written.disk?.expected;

      if (
        (imp.vmId !== null && !canRecordSurvivor) ||
        imp.diskBytes === undefined ||
        imp.isDiskGrowPending === undefined ||
        (expected !== undefined &&
          (expected.diskBytes !== imp.diskBytes ||
            expected.isDiskGrowPending !== imp.isDiskGrowPending ||
            expected.storedDiskChangedAtMs !== imp.storedDiskChangedAtMs))
      ) {
        return null;
      }

      const bytes = written.disk?.bytes ?? imp.diskBytes;
      const pending = written.disk?.pending ?? imp.isDiskGrowPending;

      return {
        state: imp.state,
        reason: bytes === imp.diskBytes ? null : 'resized',
        disk: { bytes, pending },
      };
    })
    .with({ kind: 'disk-grown' }, (grow) => {
      if (imp.diskBytes === undefined || grow.diskBytes < imp.diskBytes) {
        return null;
      }

      return {
        state: imp.state,
        reason: grow.diskBytes === imp.diskBytes ? null : 'resized',
        disk: { bytes: grow.diskBytes, pending: true },
      };
    })
    .with({ kind: 'disk-measured' }, (measurement) => {
      if (imp.diskBytes === undefined || imp.isDiskGrowPending === undefined) {
        return null;
      }

      return {
        state: imp.state,
        reason: null,
        disk: {
          bytes: measurement.diskBytes,
          pending: imp.isDiskGrowPending || measurement.diskBytes > imp.diskBytes,
        },
      };
    })
    .with({ kind: 'disk-fitted' }, (fit) => {
      const allowed =
        fit.vmID === null
          ? imp.state === 'stopped' || imp.state === 'error'
          : imp.state === 'running';

      if (!allowed || imp.vmId !== fit.vmID || imp.diskBytes === undefined) {
        return null;
      }

      return {
        state: imp.state,
        reason: null,
        disk: { bytes: imp.diskBytes, pending: fit.pending ?? false },
      };
    })
    .with({ kind: 'sleeping' }, (sleep) => {
      const isFork = sleep.vmID === null;

      if (imp.vmId !== sleep.vmID || imp.state !== (isFork ? 'creating' : 'running')) {
        return null;
      }

      return {
        state: 'sleeping',
        vmId: null,
        reason: 'slept',
        sleptAt: sleep.sleptAt,
        detail: sleep.detail,
        ...buildFaultHold(sleep.fault, sleep.vmID, sleep.unexpected === true, imp.awakeSince),
        ...(isFork && { via: 'memory fork' as const }),
      };
    })
    .with({ kind: 'running' }, (wake) => {
      if (imp.state !== 'sleeping' || imp.vmId !== null) {
        return null;
      }

      return {
        state: 'running',
        vmId: wake.vmID,
        reason: 'woke',
        error: null,
        sleptAt: null,
        firecrackerVersion: wake.firecrackerVersion,
        detail: wake.detail,
      };
    })

    .with({ kind: 'stopped' }, (stop) => ({
      state: 'stopped',
      reason: 'stopped',
      vmId: null,
      ...(stop.trigger !== undefined && { detail: { trigger: stop.trigger } }),

      ...(stop.error !== undefined && { error: stop.error }),
      ...(stop.oom === true && { error: OOM_KILL_TRIGGER }),
      ...buildFaultHold(
        stop.fault,
        imp.vmId,
        stop.unexpected === true && stop.oom !== true,
        imp.awakeSince,
      ),
    }))
    .with({ kind: 'failed' }, (failure) => {
      const clearedVM = failure.replacedVM ?? (imp.vmId === null ? null : failure.endedVM);

      if (failure.survivor === null && clearedVM !== undefined && imp.vmId !== clearedVM) {
        return null;
      }

      return {
        state: 'error',
        reason: 'failed',
        error: failure.error,
        ...(failure.survivor === null &&
          buildFaultHold(
            failure.fault,
            failure.endedVM ?? imp.vmId,
            failure.unexpected === true,
            imp.awakeSince,
          )),
        ...(failure.survivor !== undefined && { vmId: failure.survivor }),
      };
    })
    .with({ kind: 'survivor-exited' }, (exit) => {
      if (imp.state !== 'error' || imp.vmId !== exit.vmID) {
        return null;
      }

      const hold = buildFaultHold(exit.fault, exit.vmID, exit.unexpected === true, imp.awakeSince);

      return hold.hasOopsHold === true
        ? { state: 'stopped', reason: 'stopped', vmId: null, ...hold }
        : { state: 'error', reason: null, vmId: null };
    })
    .with({ kind: 'booted' }, (boot) => ({
      state: 'running',
      reason: 'booted',
      vmId: boot.vmID,
      detail: boot.detail,
      countsWake: boot.cause === 'wake_fallback',
      error: null,
      sleptAt: null,
      firecrackerVersion: boot.firecrackerVersion,
    }))
    .with({ kind: 'adopted' }, (adopt) => ({
      state: 'running',
      reason: 'adopted',
      vmId: adopt.vmID,
      ...(adopt.firecrackerVersion !== undefined && {
        error: null,
        sleptAt: null,
        firecrackerVersion: adopt.firecrackerVersion,
      }),
    }))
    .with({ kind: 'disk-swapped' }, (swap) =>
      imp.vmId !== null || imp.state === 'creating' || imp.state === 'running'
        ? null
        : {
            state: 'stopped',
            reason: 'restored',
            ...(imp.hasOopsHold !== true && { error: null }),
            sleptAt: null,
            nextBootCause: 'restore',
            detail: { trigger: swap.checkpointId, durationMs: swap.durationMs },
          },
    )
    .with({ kind: 'received' }, (receive) => {
      if (receive.isWarm) {
        requireTransition(imp.state, 'sleeping', 'commit a warm move', 'warm move');
      }

      return receive.isWarm
        ? {
            state: 'sleeping',
            reason: 'updated',
            sleptAt: new Date(receive.committedAt),
            via: 'warm move',
          }
        : { state: imp.state, reason: 'updated' };
    })
    .with({ kind: 'rebooted' }, (reboot) =>
      imp.hasOopsHold === true && imp === reboot.observed
        ? {
            state: imp.state,
            reason: 'repaired',
            hasOopsHold: false,
            oopsBootId: null,
          }
        : null,
    )
    .with({ kind: 'fallback' }, (fallback) => ({
      state: fallback.keepMemory === true ? 'sleeping' : 'stopped',
      reason: fallback.trigger === undefined ? 'repaired' : 'stopped',
      vmId: null,
      ...(fallback.keepMemory !== true && { nextBootCause: 'wake_fallback' as const }),
      ...(fallback.trigger !== undefined && { detail: { trigger: fallback.trigger } }),
      ...buildFaultHold(fallback.fault, fallback.vmID, fallback.unexpected === true),
    }))
    .with({ kind: 'lost' }, (lost) => {
      const fault = buildFaultHold(lost.fault, imp.vmId, !lost.oom, imp.awakeSince);
      const trigger = fault.error ?? (lost.oom && lost.sleptAt === null ? OOM_KILL_TRIGGER : null);

      return {
        reason: 'repaired',
        vmId: null,
        ...(lost.sleptAt === null
          ? {
              state: 'stopped' as const,
              awakeUntil: lost.awakeUntil,
              nextBootCause: 'recovery' as const,
            }
          : { state: 'sleeping' as const, sleptAt: lost.sleptAt, awakeUntil: lost.sleptAt }),
        ...(trigger !== null && { detail: { trigger }, error: trigger }),
        ...fault,
      };
    })
    .exhaustive();

  if (change !== null && change.state !== imp.state) {
    requireTransition(imp.state, change.state, `move to ${change.state}`, change.via);
  }

  return change;
}

function buildFaultHold(
  fault: KernelFault | null | undefined,
  vmID: string | null,
  unexpected: boolean,
  awakeSince?: Date | null,
): Pick<ImpStateChange, 'hasOopsHold' | 'oopsBootId' | 'error'> {
  if (!fault || !hasKernelFault(fault, vmID, unexpected, awakeSince)) {
    return {};
  }

  return { hasOopsHold: true, oopsBootId: fault.bootID, error: KERNEL_OOPS_TRIGGER };
}

export function hasKernelFault(
  fault: KernelFault | null,
  vmID: string | null,
  unexpected: boolean,
  awakeSince?: Date | null,
): boolean {
  if (!fault) {
    return false;
  }

  // A sample followed by a clear taint flag places this VM before the fault even
  // if the host clock moved back. A later VM can reuse a thread ID.
  const order = vmID === null ? undefined : fault.vmOrder?.get(vmID);

  if (order === 'after' || (order === undefined && (awakeSince?.getTime() ?? 0) > fault.seenAt)) {
    return false;
  }

  return fault.owners === null ? unexpected : vmID !== null && fault.owners.has(vmID);
}
