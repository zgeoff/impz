import { expect, test } from 'bun:test';
import { BootParamsSchema } from './boot-params';

test('it reads the params of a boot stored before the inside link as having no link', () => {
  const result = BootParamsSchema.safeParse({
    vmId: 'vm-1',
    impId: 'imp-1',
    slot: 3,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
    readOnlyFiles: ['/k', '/s'],
    purpose: 'boot',
    arch: 'x86_64',
    kernelPath: '/k',
    systemDrivePath: '/s',
    hostname: 'dev',
    vcpus: 1,
    maxMemoryMib: 512,
    hugePages: null,
    dns: ['1.1.1.1'],
    isIdentityReset: false,
  });

  expect(result.data?.link).toBeNull();
});
