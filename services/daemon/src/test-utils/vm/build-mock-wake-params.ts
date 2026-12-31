import type { WakeParams } from '../../core/life/load/wake-params';

export function buildMockWakeParams(overrides: Partial<WakeParams> = {}): WakeParams {
  return {
    vmId: 'v_wake',
    impId: 'imp-1',
    slot: 1,
    leaseId: 'lease-1',
    cpu: { limit: null, weight: 100 },
    memoryMib: 256,
    jailUid: null,
    readOnlyFiles: [],
    hugePages: null,
    memory: {
      artifactId: 'sl-1',
      vmstate: '/artifacts/sl-1/vmstate',
      memFile: '/artifacts/sl-1/mem',
    },
    expectedAgentVersion: null,
    claim: null,
    fork: null,
    template: null,
    ...overrides,
  };
}
