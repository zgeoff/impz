import { expect, test } from 'bun:test';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { createVMRecords } from './create-vm-records';

function setupTest() {
  const paths = buildTestVmPaths('/data', 'imp-1');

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
    finder: {
      findGroup: (handle) =>
        handle.vmId === 'v_one'
          ? {
              record: {
                impId: 'imp-1',
                vmId: 'v_one',
                jailUid: null,
                vmm: { pid: 42, startTicks: 7 },
                jailer: null,
                pageHandler: null,
                apiSocket: paths.apiSocket,
                stage: 'launched',
                launchedAtMs: 1000,
              },
              paths,
              pid: 42,
              startTicks: 7,
            }
          : null,
    },
  });

  return { records, failures };
}

test('#read returns what the record of a VM says', () => {
  const ctx = setupTest();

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

  ctx.failures.push(row.failure);

  const stopped = ctx.records.stop('v_one');

  await expect(stopped).rejects.toBeInstanceOf(VmSurvivedError);
  await expect(stopped).rejects.toMatchObject(row.survived);
});
