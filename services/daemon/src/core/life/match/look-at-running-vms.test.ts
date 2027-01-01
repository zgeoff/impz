import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import { createVMSightings } from './create-vm-sightings';
import { lookAtNewVM, lookAtRunningVMs } from './look-at-running-vms';

async function setupTest() {
  const database = await createTestDatabase();

  const gone = new Set<string>();
  const counted = new Set<string>();

  const deps = {
    db: database.db,
    kernelOops: { readFlag: () => 'clear' as const },
    sightings: createVMSightings({
      now: () => 0,
      probeVm: (vm) => Promise.resolve(!gone.has(vm.vmId)),
      threads: null,
    }),
    faults: {
      startSample: () => () => {},
      sampleKernelFault: () => {},
      rememberClearSample: () => {},
    },
    usage: {
      keepOnly: (isKept: (vmID: string) => boolean) => {
        for (const vmID of [...counted].filter((id) => !isKept(id))) {
          counted.delete(vmID);
        }
      },
    },
  };

  return { deps, gone, counted };
}

test('it keeps the count of a VM that started before its imp is stored as running', async () => {
  const ctx = await setupTest();

  await lookAtNewVM(ctx.deps, 'a', buildFirecrackerHandle('v_10'));

  ctx.counted.add('v_10');

  await lookAtRunningVMs(ctx.deps);

  expect([...ctx.counted]).toStrictEqual(['v_10']);
});

test('it forgets the count of a VM that is gone', async () => {
  const ctx = await setupTest();

  await lookAtNewVM(ctx.deps, 'a', buildFirecrackerHandle('v_10'));

  ctx.counted.add('v_10');
  ctx.gone.add('v_10');

  await lookAtRunningVMs(ctx.deps);

  expect([...ctx.counted]).toBeEmpty();
});
