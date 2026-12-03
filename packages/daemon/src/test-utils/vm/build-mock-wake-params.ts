import type { WakeParams } from '../../vm/runtime/wake-params';

export function buildMockWakeParams(overrides: Partial<WakeParams> = {}): WakeParams {
  return {
    vmId: 'v_wake',
    impId: 'imp-1',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 256,
    jailUid: null,
    readOnlyFiles: [],
    hugePages: null,
    memoryCreatedAt: 1000,
    expectedAgentVersion: null,
    ...overrides,
  };
}
