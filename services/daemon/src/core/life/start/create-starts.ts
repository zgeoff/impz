import { formatImpRef } from '@impz/api';
import type { ColdBootCause } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { pickColdBootLink } from '../../../host-net/leases/pick-cold-boot-link';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import {
  buildRebootNeededError,
  buildStoppingError,
} from '../../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { createSemaphore } from '../../../platform/process/semaphore';
import { buildVmId } from '../../../vm/imps-contract/vm-handle';
import type { HugePages } from '../../../vm/runtime';
import { admitColdVm } from '../../../vm/runtime/admit-cold-vm';
import { findSurvivor } from '../../../vm/runtime/find-survivor';
import { getColdPoolCharge } from '../../../vm/runtime/get-pool-charge-mib';
import { pickColdPages, readPageSettings } from '../../../vm/runtime/pick-huge-pages';
import type { BootParent } from '../../../vm/runtime/types';
import type { RunningVm } from '../../../vm/runtime/vm-runtime';
import { requireTransition } from '../../state/require-transition';
import type { ObservedImpFact, WriteWithFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import type { ChildVmOps } from '../boot/build-child-boot';
import { writeBootIdentity } from '../boot/write-boot-identity';
import type { ColdBootRecord } from '../boot/write-boot-identity';
import { holdColdTemplate } from './hold-cold-template';
import { pickTemplatesOffReason } from './pick-templates-off-reason';
import { requireImpImageArch } from './require-imp-image-arch';
import { requireNoOopsHold } from './require-no-oops-hold';
import { setUpBootLease } from './set-up-boot-lease';
import { setUpColdBootLease } from './set-up-cold-boot-lease';
import type { ColdBootLeasePurpose } from './set-up-cold-boot-lease';
import { startColdVm } from './start-cold-vm';
import type { StartDependencies } from './types';

interface AdmittedStart {
  readonly vmId: string;
  readonly address: SlotAddress;
  readonly hugePages: HugePages;
  readonly admitStarted: number;
  readonly isResumed: boolean;
  readonly signal?: AbortSignal | undefined;
}

interface NewStartOptions {
  readonly isResumed?: boolean;
  readonly signal?: AbortSignal | undefined;

  // answers what commits with the record of a boot that started and failed
  readonly prepareFailure?: (error: unknown) => Promise<WriteWithFact>;
}

export interface Starts extends Pick<ChildVmOps, 'prepareChildBoot' | 'finishChildBoot'> {
  // boots an imp that is stopped or in error; one that is refused stays as it was
  readonly startImp: (imp: HeldRecord) => Promise<HeldRecord>;

  // A start that is refused before it launches leaves the row as it was, and its caller takes the
  // new imp away again.
  readonly startNewImp: (
    imp: HeldRecord,
    diskReady: Promise<unknown>,
    options: NewStartOptions,
  ) => Promise<HeldRecord>;

  // the boot of a wake whose runtime gave up on its memory, and the record of it
  readonly startFallback: (imp: HeldRecord) => Promise<RunningVm>;
  readonly writeFallback: (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<Omit<ColdBootRecord, 'cause'>>,
  ) => Promise<HeldRecord>;
}

// A template restore reads its memory file in; past a few at once they slow each other more than
// they gain.
const RESTORE_CONCURRENCY = 4;

export function createStarts(deps: Readonly<StartDependencies>): Starts {
  const templateSlots = createSemaphore(RESTORE_CONCURRENCY);

  const admitPages = (
    imp: HeldRecord,
    vmID: string,
    maySleepImps: boolean,
    signal?: AbortSignal,
  ): Promise<HugePages> =>
    admitColdVm(deps, imp, vmID, {
      ...pickColdPages(readPageSettings(deps), imp),
      maySleepImps,
      signal,
      getPoolCharge: getColdPoolCharge,
    });

  // gates a start and asks for its RAM, and takes nothing back when it is refused
  const admitStart = async (
    imp: HeldRecord,
    options: Pick<NewStartOptions, 'isResumed' | 'signal'> = {},
  ): Promise<AdmittedStart> => {
    if (deps.isStopping()) {
      throw buildStoppingError();
    }

    await requireNoOopsHold(deps, imp);

    const address = deps.findAddress(imp.slot);
    const admitStarted = performance.now();
    const vmId = buildVmId();

    const hugePages = await admitPages(imp, vmId, options.isResumed !== true, options.signal);

    return {
      vmId,
      address,
      hugePages,
      admitStarted,
      isResumed: options.isResumed === true,
      signal: options.signal,
    };
  };

  const runAdmitted = async (
    imp: HeldRecord,
    admitted: Readonly<AdmittedStart>,
    options: Readonly<{ diskReady?: Promise<unknown>; replacedVM?: string }> = {},
    parent?: BootParent & { skipTemplate: boolean },
  ): Promise<RunningVm> => {
    const setupStarted = performance.now();
    const loadBefore = deps.host.hostLoad?.read() ?? null;

    await deps.egress.requireImp(imp.id);

    const isNetnsOn = deps.config.guestNetns !== null;
    const link = pickColdBootLink(isNetnsOn, admitted.address.guestIp6 !== null, admitted.address);

    // the template is chosen before the lease, because a restore needs a `claiming` one
    const template =
      parent?.skipTemplate === true ? null : await holdColdTemplate(deps, imp, admitted.hugePages);

    const setUpLease = (purpose: ColdBootLeasePurpose) =>
      setUpColdBootLease(deps, imp, { purpose, link, address: admitted.address });

    // the boot attaches to the lease that this setup ends with: the one it kept or the one it made
    const booting = await setUpBootLease(
      {
        releaseTemplate: async (files) => {
          await deps.templates?.release(files, imp.id);
        },
      },
      imp,
      template,
      setUpLease,
    );

    const hostSteps = {
      admit: Math.round(setupStarted - admitted.admitStarted),
      setup: Math.round(performance.now() - setupStarted),
    };

    return startColdVm(deps, {
      vmId: admitted.vmId,
      ...(parent && { parent }),
      ...(options.replacedVM !== undefined && { replacedVM: options.replacedVM }),
      imp,
      paths: deps.findPaths(imp.id),
      lease: booting.lease,
      template: booting.template,
      admitKernel: (vmID) => admitPages(imp, vmID, !admitted.isResumed, admitted.signal),
      setUpKernelLease: () => {
        if (deps.faults.findEnd(imp.id)?.kind === 'boot') {
          throw buildRebootNeededError(formatImpRef(imp));
        }

        return setUpLease('kernel');
      },
      runRestore: templateSlots.run,
      hugePages: admitted.hugePages,
      hostSteps,
      loadBefore,
      diskReady: options.diskReady ?? Promise.resolve(),
    });
  };

  const prepareFact = async (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<ColdBootRecord>,
  ): Promise<ObservedImpFact> => {
    await deps.observeGuest(imp, vm.handle);

    return writeBootIdentity(imp, deps, vm, boot);
  };

  const writeStarted = async (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<ColdBootRecord>,
  ): Promise<HeldRecord> => {
    const fact = await prepareFact(imp, vm, boot);
    const running = await deps.updateState(imp, fact);

    if (running.isIdentityResetPending) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('the identity reset did not finish ({identityReset}); the next boot tries again', {
          identityReset: vm.identityReset ?? 'no report',
        });
    }

    return running;
  };

  const writeFailure = async (
    imp: HeldRecord,
    error: unknown,
    failed: Readonly<{ vmID: string; started?: RunningVm | null; writeAlso?: WriteWithFact }>,
  ): Promise<void> => {
    const started = failed.started ?? null;
    const reported = findSurvivor(error);
    const failedVMID = started?.handle.vmId ?? failed.vmID;
    const isEnded = reported === null && deps.admission.endStart(failedVMID);
    const survivorID = isEnded ? null : (reported?.vmId ?? failedVMID);

    if (survivorID !== null) {
      deps.holdSurvivor(imp, survivorID, started?.hugePages);
    }

    const message = getErrorMessage(error);

    getImpdLogger('imps').with({ imp: imp.name }).info('{message}', { message });

    await deps.updateState(
      imp,
      { kind: 'failed', survivor: survivorID, error: message.split('\n')[0] ?? '' },
      failed.writeAlso,
    );
  };

  const runStart = async (
    imp: HeldRecord,
    options: Readonly<{ diskReady?: Promise<unknown>; replacedVM?: string } & NewStartOptions> = {},
  ): Promise<HeldRecord> => {
    const admitted = await admitStart(imp, options);

    let started: RunningVm | null = null;

    try {
      // A memory snapshot loads only with the disk it was taken with. It goes
      // after admission, so an imp the budget turns away keeps it.
      await deps.dropMemory(imp.id);

      started = await runAdmitted(imp, admitted, options);

      return await writeStarted(imp, started, buildBootRecord(deps.config, 'start'));
    } catch (error) {
      const writeAlso = await options.prepareFailure?.(error);

      await writeFailure(imp, error, {
        vmID: admitted.vmId,
        started,
        ...(writeAlso !== undefined && { writeAlso }),
      });

      throw error;
    }
  };

  return {
    startImp: async (imp) => {
      await deps.diskBudget.requireRoom(0);

      requireTransition(imp.state, 'running', 'start');

      await requireImpImageArch(deps, imp);

      await deps.stopVM(imp);

      if (imp.vmId === null) {
        return runStart(imp);
      }

      const exit: ObservedImpFact =
        imp.state === 'error' ? { kind: 'survivor-exited', vmID: imp.vmId } : { kind: 'stopped' };

      const cleared = await deps.updateState(imp, exit);

      return runStart(cleared, { replacedVM: imp.vmId });
    },
    startNewImp: (imp, diskReady, options) => runStart(imp, { ...options, diskReady }),
    startFallback: async (imp) => {
      const admitted = await admitStart(imp);

      try {
        // The fresh guest writes the disk, so the memory goes before it launches, and a stop that
        // ends it can never leave a memory that a later wake loads. A boot that admission refused
        // never gets here, so its imp keeps the memory.
        await deps.dropMemory(imp.id);

        return await runAdmitted(imp, admitted);
      } catch (error) {
        await writeFailure(imp, error, { vmID: admitted.vmId });

        throw error;
      }
    },
    writeFallback: async (imp, vm, boot) => {
      try {
        return await writeStarted(imp, vm, { ...boot, cause: 'wake_fallback' });
      } catch (error) {
        await writeFailure(imp, error, { vmID: vm.handle.vmId, started: vm });

        throw error;
      }
    },
    prepareChildBoot: async (imp, parent, skipTemplate, options) => {
      const admitted = await admitStart(imp, options);

      return {
        vmID: admitted.vmId,
        launch: () => runAdmitted(imp, admitted, {}, { ...parent, skipTemplate }),
      };
    },
    finishChildBoot: (imp, vm, cause, reason) =>
      prepareFact(imp, vm, buildBootRecord(deps.config, cause, reason)),
  };
}

function buildBootRecord(
  config: Parameters<typeof pickTemplatesOffReason>[0],
  cause: Exclude<ColdBootCause, 'recovery' | 'unknown'>,
  reason?: string,
): ColdBootRecord {
  return { cause, reason: reason ?? pickTemplatesOffReason(config), fallback: null };
}
