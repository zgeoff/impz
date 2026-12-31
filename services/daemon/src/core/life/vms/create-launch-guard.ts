import type { VmPhase } from '../../../vm/runtime/vm-runtime';
import type { VMsDependencies } from './types';

// what a caller that waits for its start in this process needs to know of the VM's end, which it
// commits itself; nobody waits for a start that goes on after a restart
interface WaitingCaller {
  readonly replacedVM: string | undefined;
  isHeld: boolean;
  isTemplate: boolean;
  startedAtMs: number | undefined;
}

interface GuardedLaunch<T> {
  readonly impID: string;
  readonly vmID: string;

  // a boot template's restore, whose failed VM counts as a boot
  readonly isTemplate: boolean;
  readonly admit: () => Promise<void>;
  readonly launch: () => Promise<T>;
}

interface LaunchGuard {
  readonly launch: <T>(request: GuardedLaunch<T>) => Promise<T>;

  // remembers a VM that is gone with no record, whose end the next launch under its ID writes
  readonly keepPhase: (vmID: string, phase: VmPhase) => VmPhase;

  // Stops a VM, writes how it ended and drops its record, which a failure keeps. A VM with no record
  // is a no-op.
  readonly removeVM: (vmID: string) => Promise<void>;

  // the same for a VM that is about to launch again under its ID, which keeps its grant
  readonly removeRemains: (vmID: string) => Promise<void>;
  readonly runForCaller: <T>(
    vmID: string,
    replacedVM: string | undefined,
    run: () => Promise<T>,
  ) => Promise<T>;
}

interface LaunchGuardDependencies extends VMsDependencies {
  readonly kind: 'boot' | 'wake';
}

// A VM launches only with memory granted to it, never beside what an earlier launch under its ID
// left, and its end is written before its record goes.
export function createLaunchGuard(deps: Readonly<LaunchGuardDependencies>): LaunchGuard {
  const callers = new Map<string, WaitingCaller>();
  const missing = new Set<string>();

  // the VMs that are about to launch again, whose earlier end is written
  const ended = new Set<string>();

  const writeEnd = async (
    vm: Readonly<{ impID: string; vmID: string }>,
    how: 'lost' | 'stopped',
    isRelaunching: boolean,
  ): Promise<void> => {
    const calls = deps.findCalls();
    const current = callers.get(vm.vmID);
    const caller = current?.startedAtMs === undefined ? undefined : current;

    const isTemplate =
      caller === undefined && deps.kind === 'wake'
        ? await calls.probeBootTemplate(vm.impID, vm.vmID)
        : caller?.isTemplate === true;

    const startedAtMs =
      deps.findRuntime().records.read(vm.vmID)?.launchedAtMs ?? caller?.startedAtMs;

    const replacedVM = caller?.replacedVM;

    const isHeld = await calls.writeVmEnd({
      impID: vm.impID,
      vmID: vm.vmID,
      kind: isTemplate ? 'boot' : deps.kind,
      how,
      recovered: caller === undefined,
      ...(startedAtMs !== undefined && { startedAtMs }),
      ...(replacedVM !== undefined && { replacedVM }),
      ...(isRelaunching && { isRelaunching: true }),
    });

    if (caller !== undefined) {
      caller.isHeld = isHeld;
    }
  };

  const endVM = async (vmID: string, isRelaunching: boolean): Promise<void> => {
    const records = deps.findRuntime().records;
    const record = records.read(vmID);

    if (record === null) {
      return;
    }

    await records.stop(vmID);

    const how = records.read(vmID)?.isStopped === true ? 'stopped' : 'lost';

    await writeEnd({ impID: record.impID, vmID }, how, isRelaunching);

    records.remove(vmID);

    if (isRelaunching) {
      ended.add(vmID);
    }
  };

  const requireGone = (vm: Readonly<{ impID: string; vmID: string }>): void => {
    if (!deps.findRuntime().probeVmGone(vm.impID, vm.vmID)) {
      throw new Error(`Cannot confirm exit for VM ${vm.vmID}`);
    }
  };

  // a launch after the first one under its ID, in this process or before a restart
  const endEarlierLaunch = async (
    vm: Readonly<{ impID: string; vmID: string }>,
    caller: WaitingCaller | undefined,
  ): Promise<void> => {
    if (deps.findRuntime().records.read(vm.vmID) !== null) {
      await endVM(vm.vmID, true);
    } else if (missing.has(vm.vmID)) {
      requireGone(vm);

      await writeEnd(vm, 'lost', true);

      missing.delete(vm.vmID);
    }

    const isHeld = await deps.findCalls().probeVmHeld(vm.impID);

    if (caller?.isHeld === true || isHeld) {
      throw new Error('the host must reboot before this VM can launch again');
    }
  };

  // the parts of impd can refuse a start after the memory is granted, and no VM is left to end the
  // grant with
  const askForMemory = async (
    request: Pick<GuardedLaunch<unknown>, 'admit' | 'impID' | 'vmID'>,
  ): Promise<void> => {
    try {
      await request.admit();
    } catch (error) {
      await deps.findCalls().releaseGrant(request.impID, request.vmID);

      throw error;
    }
  };

  return {
    launch: async (request) => {
      const calls = deps.findCalls();
      const caller = callers.get(request.vmID);

      if (caller !== undefined && caller.startedAtMs === undefined) {
        caller.isTemplate = request.isTemplate;
      } else {
        await endEarlierLaunch(request, caller);
      }

      ended.delete(request.vmID);

      const isAsking = !calls.hasGrant(request.vmID);

      if (isAsking) {
        requireGone(request);

        await askForMemory(request);
      }

      const startedAtMs = deps.now();

      try {
        calls.recordVmLaunch(request.impID, request.vmID);

        if (caller !== undefined) {
          caller.startedAtMs = startedAtMs;
        }

        return await request.launch();
      } catch (error) {
        const runtime = deps.findRuntime();

        // a launch that left nothing gives back the grant that it asked for
        if (
          isAsking &&
          runtime.records.read(request.vmID) === null &&
          runtime.probeVmGone(request.impID, request.vmID)
        ) {
          await writeEnd(request, 'stopped', false);
        }

        throw error;
      }
    },
    keepPhase: (vmID, phase) => {
      if (phase === 'gone' && !ended.has(vmID) && deps.findRuntime().records.read(vmID) === null) {
        missing.add(vmID);
      }

      return phase;
    },
    removeVM: (vmID) => endVM(vmID, false),
    removeRemains: (vmID) => endVM(vmID, true),
    runForCaller: async (vmID, replacedVM, run) => {
      callers.set(vmID, { replacedVM, isHeld: false, isTemplate: false, startedAtMs: undefined });

      try {
        return await run();
      } finally {
        callers.delete(vmID);
      }
    },
  };
}
