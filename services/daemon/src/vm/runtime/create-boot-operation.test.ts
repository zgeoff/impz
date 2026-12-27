import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { buildMockSlotLease } from '../../test-utils/host-net/build-mock-slot-lease';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import type { BootConfig } from '../backends/firecracker/types';
import { buildBootParams } from './build-boot-params';
import { createBootOperation } from './create-boot-operation';
import type { VmSteps } from './vm-steps';

function setupTest() {
  const configs: BootConfig[] = [];
  const paths = buildTestVmPaths('/data', 'imp-1');

  const steps: VmSteps = {
    launch: () => Promise.reject(new Error('the step call is not stubbed')),
    inspect: () => Promise.reject(new Error('the step call is not stubbed')),
    configureBoot: (_handle, config) => {
      configs.push(config);

      return Promise.resolve();
    },
    loadMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    resume: () => Promise.reject(new Error('the step call is not stubbed')),
    waitForGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    waitForParkedGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    claimParkedGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    claimGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    checkMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    copyMemoryBase: () => Promise.reject(new Error('the step call is not stubbed')),
    pause: () => Promise.reject(new Error('the step call is not stubbed')),
    writeMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    readDirtyTracking: () => Promise.reject(new Error('the step call is not stubbed')),
    finishMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    commitMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    stop: () => Promise.reject(new Error('the step call is not stubbed')),
  };

  // the lease that the slot holds now, which the guest's link and tap come from
  const lease = buildMockSlotLease({
    impId: 'imp-1',
    slot: 1,
    leaseId: 'lease-2',
    link: buildMockGuestLink({ ip: '10.66.0.2/30' }),
    attachment: { kind: 'host-tap', tap: 'imp1' },
  });

  const operation = createBootOperation({
    steps,
    groups: {
      list: () => [],
      readCurrent: () => null,
      write: () => {},
      hold: () => {},
      read: () => null,
      remove: () => {},
    },
    firecrackerBin: 'firecracker',
    findVmPaths: () => paths,
    findGroup: () => null,
    findAddress: (slot) =>
      deriveSlotAddress(slot, {
        subnet: { network: 0x0a_42_00_00, prefixLength: 16 },
        portBase: 20_000,
        prefix6: null,
      }),
    readLease: () => Promise.resolve(lease),
    describeFailure: () => ({ reason: 'stubbed', logTail: '' }),
    setupCgroup: () => null,
    findJail: () => null,
    awaitDisk: () => Promise.resolve(),
  });

  const runConfigure = (params: ReturnType<typeof buildBootParams>) => {
    const step = operation.definition.steps.find((candidate) => candidate.name === 'configureBoot');

    invariant(step, 'step configureBoot is missing');

    return step.run({
      operationId: 'op-1',
      targetId: 'imp-1',
      params,
      signal: new AbortController().signal,
      undoRecord: null,
      writeUndo: () => Promise.resolve(),
    });
  };

  return { configs, lease, runConfigure };
}

test('it configures a boot stored with no lease ID with the link and tap of the lease that its slot holds', async () => {
  const ctx = setupTest();

  const stored = {
    ...buildBootParams(
      {
        impId: 'imp-1',
        slot: 1,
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
      ctx.lease,
      'vm-1',
    ),
    leaseId: null,
    link: buildMockGuestLink({ ip: '10.66.0.42/30' }),
  };

  await ctx.runConfigure(stored);

  expect(ctx.configs.map((config) => ({ tap: config.tap, link: config.link }))).toStrictEqual([
    { tap: 'imp1', link: ctx.lease.link },
  ]);
});
