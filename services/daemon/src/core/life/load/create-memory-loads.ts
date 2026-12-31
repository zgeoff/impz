import { hasFeature } from '../../../vm/agent-client/build-agent-outdated-error';
import type { UnusableMemory } from '../../../vm/imps-contract/types';
import type { VmRuntime } from '../../../vm/runtime/vm-runtime';
import { createWakeVMs } from '../vms/create-wake-vms';
import type { VMsDependencies } from '../vms/types';
import { createWakeOperation } from './create-wake-operation';
import { runWake } from './run-wake';
import type { LoadContext, MemoryLoads, WakeOperationDeps, WakeRequest } from './types';

type MemoryHost = Pick<VmRuntime, 'findIncompatibility' | 'readHostIdentity'>;

interface MemoryLoadsDependencies
  extends
    Omit<WakeOperationDeps, 'awaitDisk' | 'findCalls' | 'findVMs' | 'isDiskPending'>,
    Pick<LoadContext, 'findCalls' | 'findRunner'> {
  // the VM runtime, which is built after the loads
  readonly findRuntime: () => MemoryHost & ReturnType<VMsDependencies<'wakes'>['findRuntime']>;
}

export function createMemoryLoads(deps: Readonly<MemoryLoadsDependencies>): MemoryLoads {
  const pendingDisks: LoadContext['pendingDisks'] = new Map();

  const findVMs = createWakeVMs(deps);

  const operation = createWakeOperation({
    ...deps,
    findVMs,
    awaitDisk: (impId) =>
      pendingDisks.get(impId) ??
      Promise.reject(new Error(`no disk of imp ${impId} is pending for its restore`)),
    isDiskPending: (impId) => pendingDisks.has(impId),
  });

  const context = { ...deps, findVMs, operation, pendingDisks };

  return {
    definitions: [operation.definition, operation.claimDefinition, operation.templateDefinition],
    wakeVM: async (request) => {
      const unusable = readUnusableMemory(deps.findRuntime(), request);

      const outcome = await runWake(context, request, unusable);

      return outcome;
    },
    readRefusal: (request) => readUnusableMemory(deps.findRuntime(), request),
  };
}

function readUnusableMemory(vms: MemoryHost, request: WakeRequest): UnusableMemory | null {
  // a boot template's key hashes the guest kernel, system drive, Firecracker and snapshot versions,
  // the host kernel and the CPU, so its restore checks no memory identity and no agent version
  if (request.claim?.kind === 'template') {
    return null;
  }

  if (request.memory === undefined) {
    return { code: 'none' };
  }

  const incompatible = vms.findIncompatibility(request.memory, vms.readHostIdentity());

  if (incompatible !== null) {
    return incompatible;
  }

  // an agent that cannot reidentify would keep the identity in the memory, so the memory is
  // another guest's, and no operation starts for it
  if (request.claim !== null && !hasFeature(request.expectedAgentVersion, 'reidentify')) {
    return {
      code: 'wrong-guest',
      detail: `the agent of the memory is ${request.expectedAgentVersion ?? 'of an unknown version'}, and cannot take a new identity`,
    };
  }

  return null;
}
