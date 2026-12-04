import type { VmRuntimeDeps } from '../../vm/runtime/create-vm-runtime';

export function buildStubSleepArtifacts(): VmRuntimeDeps['artifacts'] {
  return { commitStaged: () => Promise.reject(new Error('this runtime commits no sleep')) };
}
