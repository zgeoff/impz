import type { WakeParams } from '../../core/life/load/wake-params';
import { buildMockWakeParams } from './build-mock-wake-params';

// The params of a boot template's restore: the template's files, a placeholder drive and the claim
// that the parked agent takes.
export function buildMockTemplateWakeParams(overrides: Partial<WakeParams> = {}): WakeParams {
  return buildMockWakeParams({
    memory: {
      artifactId: null,
      vmstate: '/templates/shape-1/vmstate',
      memFile: '/templates/shape-1/mem',
    },
    readOnlyFiles: ['/images/system.ext4'],
    hugePages: 'None',
    claim: { kind: 'template', hostname: 'alpha', dns: ['1.1.1.1'], isIdentityReset: false },
    template: { placeholderPath: '/templates/shape-1/placeholder.ext4' },
    ...overrides,
  });
}
