import { expect, test } from 'bun:test';
import { pickRestorePlan } from './pick-restore-plan';

function setupTest() {
  return {
    memory: { vmstate: '/m/vmstate', memFile: '/m/mem' },
    paths: { disk: '/data/imp-1/disk', vsockSocket: '/run/imp-1/vsock' },
  };
}

test.each([
  {
    label: 'an imp memory on a host tap',
    params: { fork: null, template: null, hugePages: null, isVsockOverridden: false },
    nic: { tap: 'tap0', netns: null },
    expected: {
      launch: { purpose: 'wake', memory: { vmstate: '/m/vmstate', memFile: '/m/mem' } },
      load: {},
    },
  },
  {
    label: 'the first wake of memory that a move brought, on a host tap',
    params: { fork: null, template: null, hugePages: null, isVsockOverridden: true },
    nic: { tap: 'tap0', netns: null },
    expected: {
      launch: { purpose: 'wake', memory: { vmstate: '/m/vmstate', memFile: '/m/mem' } },
      load: { vsockPath: '/run/imp-1/vsock' },
    },
  },
  {
    label: 'an imp memory in a namespace on 2 MiB pages',
    params: { fork: null, template: null, hugePages: '2M', isVsockOverridden: false },
    nic: { tap: 'tap0', netns: 'ns0' },
    expected: {
      launch: { purpose: 'wake', memory: { vmstate: '/m/vmstate', memFile: '/m/mem' } },
      load: { tap: 'tap0', hugePages: '2M' },
    },
  },
  {
    label: 'a memory fork',
    params: {
      fork: { sourceDiskPath: '/data/source/disk' },
      template: null,
      hugePages: null,
      isVsockOverridden: false,
    },
    nic: { tap: 'tap0', netns: 'ns0' },
    expected: {
      launch: {
        purpose: 'wake',
        memory: { vmstate: '/m/vmstate', memFile: '/m/mem' },
        scratchDisk: { path: '/data/source/disk', sizeFrom: '/data/imp-1/disk' },
      },
      load: { tap: 'tap0', vsockPath: '/run/imp-1/vsock' },
    },
  },
  {
    label: 'a boot template on the host pages',
    params: {
      fork: null,
      template: { placeholderPath: '/t/placeholder' },
      hugePages: 'None',
      isVsockOverridden: false,
    },
    nic: { tap: 'tap0', netns: 'ns0' },
    expected: {
      launch: {
        purpose: 'restore',
        template: { placeholderPath: '/t/placeholder', memFile: '/m/mem' },
      },
      load: { tap: 'tap0', vsockPath: '/run/imp-1/vsock', hasDirtyTracking: false },
    },
  },
  {
    label: 'a boot template on 2 MiB pages',
    params: {
      fork: null,
      template: { placeholderPath: '/t/placeholder' },
      hugePages: '2M',
      isVsockOverridden: false,
    },
    nic: { tap: 'tap0', netns: 'ns0' },
    expected: {
      launch: {
        purpose: 'restore',
        template: { placeholderPath: '/t/placeholder', memFile: '/m/mem' },
      },
      load: {
        tap: 'tap0',
        vsockPath: '/run/imp-1/vsock',
        hasDirtyTracking: false,
        hugePages: '2M',
      },
    },
  },
] as const)('#pickRestorePlan plans the launch and load of $label', (row) => {
  const ctx = setupTest();

  expect(pickRestorePlan(row.params, ctx.memory, ctx.paths, row.nic)).toStrictEqual(row.expected);
});

test('#pickRestorePlan refuses a boot template with no namespace', () => {
  const ctx = setupTest();

  expect(() =>
    pickRestorePlan(
      {
        fork: null,
        template: { placeholderPath: '/t/placeholder' },
        hugePages: '2M',
        isVsockOverridden: false,
      },
      ctx.memory,
      ctx.paths,
      { tap: 'tap0', netns: null },
    ),
  ).toThrow();
});
