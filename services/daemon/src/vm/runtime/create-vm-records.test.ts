import { expect, test } from 'bun:test';
import { VmSurvivedError } from '../../core/drivers/vm/vm-survived-error';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import type { Group } from './create-group-finder';
import { createVMRecords } from './create-vm-records';

function setupTest() {
  const paths = buildTestVmPaths('/data', 'imp-1');

  // the groups on the host, by VM ID
  const groups = new Map<string, Group>();

  // the failure of each stop to come
  const failures: Error[] = [];

  const records = createVMRecords({
    steps: {
      stop: () => {
        const failure = failures.shift();

        return failure === undefined ? Promise.resolve() : Promise.reject(failure);
      },
    },
    groups: { remove: () => {} },
    finder: { findGroup: (handle) => groups.get(handle.vmId) ?? null },
  });

  return {
    records,
    failures,
    createVM: (vmID: string, pid: number, launchedAtMs: number) => {
      groups.set(vmID, {
        record: {
          impId: 'imp-1',
          vmId: vmID,
          jailUid: null,
          vmm: { pid, startTicks: 7 },
          jailer: null,
          pageHandler: null,
          apiSocket: paths.apiSocket,
          stage: 'launched',
          launchedAtMs,
        },
        paths,
        pid,
        startTicks: 7,
      });
    },
  };
}

test('#read returns what the record of a VM says', () => {
  const ctx = setupTest();

  ctx.createVM('v_one', 42, 1000);

  expect(ctx.records.read('v_one')).toStrictEqual({
    impID: 'imp-1',
    pid: 42,
    launchedAtMs: 1000,
    hasLaunched: true,
    isStopped: false,
  });
});

test('#read returns null for a VM that no record names', () => {
  const ctx = setupTest();

  ctx.createVM('v_one', 42, 1000);

  expect(ctx.records.read('v_gone')).toBeNull();
});

test.each([
  {
    name: 'a survivor',
    failure: new Error('stop failed', { cause: new VmSurvivedError(77, 'pid 77 stayed') }),
    survived: { pid: 77, vmId: 'v_one', message: 'pid 77 stayed' },
  },
  {
    name: 'no process',
    failure: new Error('the API is gone'),
    survived: { pid: 42, vmId: 'v_one', message: 'the API is gone' },
  },
])('#stop counts the VM as surviving when its stop fails naming $name', async (row) => {
  const ctx = setupTest();

  ctx.createVM('v_one', 42, 1000);
  ctx.failures.push(row.failure);

  const stopped = ctx.records.stop('v_one');

  await expect(stopped).rejects.toBeInstanceOf(VmSurvivedError);
  await expect(stopped).rejects.toMatchObject(row.survived);
});
