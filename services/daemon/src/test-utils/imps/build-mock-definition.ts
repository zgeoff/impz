import type { Definition } from '../../core/write-imp/imp';

export function buildMockDefinition(overrides: Partial<Definition> = {}): Definition {
  return {
    name: 'quarry',
    project: 'archive',
    labels: { zone: 'west' },
    owner: { iss: 'host:spire', sub: 'token:build' },
    imageName: 'cedar',
    imageDigest: `sha256:${'b'.repeat(64)}`,
    vcpus: 3,
    memoryMib: 768,
    maxMemoryMib: 3072,
    cpuLimit: 1.5,
    cpuWeight: 212,
    diskBytes: 8_589_934_592,
    httpPort: 6543,
    servicePorts: { web: 8259 },
    isBackedUp: false,
    needsNewIdentity: false,
    needsDiskGrow: true,
    coldBoots: [
      {
        bootID: '93b24fb1-b27a-44a1-9ceb-79e5f51d7553',
        cause: 'watchdog',
        atMs: 1_742_779_638_019,
      },
    ],
    ...overrides,
  };
}
