import { expect, test } from 'bun:test';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { buildStubHostResources } from './build-stub-host-resources';

test('it builds a host that reads no VM and has no optional reading', async () => {
  const host = buildStubHostResources();
  const handle = buildFirecrackerHandle('v_one');

  const ram = await host.readVmRam(handle);
  const headroomMib = await host.readHeadroomMib([handle]);

  expect(ram).toBeNull();
  expect(headroomMib).toBe(0);

  expect([
    host.cgroups,
    host.memoryLimit,
    host.hostLoad,
    host.threads,
    host.hugePages,
    host.ksm,
  ]).toStrictEqual([null, null, null, null, null, null]);
});

test('it keeps the readers that a test overrides', async () => {
  const host = buildStubHostResources({
    readVmRam: () => Promise.resolve({ ramMib: 300, hugetlbMib: 0 }),
    hostCpus: 2,
  });

  const ram = await host.readVmRam(buildFirecrackerHandle('v_one'));

  expect(ram).toStrictEqual({
    ramMib: 300,
    hugetlbMib: 0,
  });

  expect(host.hostCpus).toBe(2);
});
