import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { buildMockGuestLink } from '../../../test-utils/vm/build-mock-guest-link';
import { buildBootParams } from './build-boot-params';

test('#buildBootParams keeps the lease ID and inside link in the params a restarted boot reads', () => {
  const link = buildMockGuestLink({ ip6: 'fd00:696d:70::2/64', gateway6: 'fd00:696d:70::1' });
  const lease = buildMockSlotLease({ slot: 3, impId: 'imp-1', leaseId: 'lease-9', link });

  const params = buildBootParams(
    {
      vmId: 'vm-1',
      impId: 'imp-1',
      slot: 3,
      cpu: { limit: null, weight: 100 },
      memoryMib: 512,
      jailUid: null,
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      hostname: 'dev',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    lease,
  );

  expect(params).toStrictEqual({
    vmId: 'vm-1',
    impId: 'imp-1',
    slot: 3,
    leaseId: 'lease-9',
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
    link,
  });
});
