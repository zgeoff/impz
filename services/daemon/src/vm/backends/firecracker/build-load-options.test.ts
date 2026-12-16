import { expect, test } from 'bun:test';
import { buildLoadOptions } from './build-load-options';

test.each([
  {
    name: 'a template restore on host pages',
    plan: {
      vmstate: 'v',
      memFile: 'm',
      tap: 'tap0',
      vsockPath: '/run/imp-1/vsock',
      hasDirtyTracking: false,
    },
    expected: {
      resumeVm: false,
      overrides: { ifaceId: 'eth0', hostDevName: 'tap0' },
      vsockPath: '/run/imp-1/vsock',
    },
  },
  {
    name: 'a wake on host pages',
    plan: { vmstate: 'v', memFile: 'm' },
    expected: { resumeVm: false, isTrackingDirtyPages: true },
  },
  {
    name: 'a template restore on 2 MiB pages',
    plan: {
      vmstate: 'v',
      memFile: 'm',
      hugePages: '2M',
      hasDirtyTracking: false,
      vsockPath: '/run/imp-1/vsock',
    },
    expected: {
      resumeVm: false,
      uffdSocket: '/run/imp-1/uffd.sock',
      hugePages: '2M',
      vsockPath: '/run/imp-1/vsock',
    },
  },
] as const)('#buildLoadOptions answers the options of $name', (row) => {
  expect(buildLoadOptions(row.plan, { uffdSocket: '/run/imp-1/uffd.sock' })).toStrictEqual(
    row.expected,
  );
});
