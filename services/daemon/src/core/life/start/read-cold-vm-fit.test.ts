import { expect, mock, test } from 'bun:test';
import { RefusalError } from '../../errors/refusal-error';
import {
  buildHugePoolRefusal,
  buildRamBudgetRefusal,
} from '../../host-memory/build-ram-budget-refusal';
import type { AdmissionRequest } from '../../host-memory/memory-admission';
import { readColdVMFit } from './read-cold-vm-fit';

function setupTest() {
  const readFit = mock<(request: Partial<AdmissionRequest>) => Promise<string>>(() =>
    Promise.resolve('now'),
  );

  const deps = {
    config: {
      bootReservePercent: 50,
      hugePages: { handlerBin: 'uffd-handler', warmCapMib: 0 },
      isElasticTransparentHugePages: true,
      isElasticPoolPages: true,
    },
    probeUffdDevice: () => true,
    probeTransparentHugePages: () => true,
    readFit,
  };

  return { deps, readFit };
}

test('it asks for the memory that a first cold start asks for', async () => {
  const ctx = setupTest();

  const answer = await readColdVMFit(ctx.deps, { name: 'dev', memoryMib: 512, maxMemoryMib: 512 });

  expect(answer).toBe('now');

  expect(ctx.readFit.mock.calls).toStrictEqual([
    [{ priorityName: 'dev', reserveMib: 256, memoryMib: 512, hugePagesMib: 512 }],
  ]);
});

test('it asks again off the pool for an elastic imp that the pool has no room for', async () => {
  const ctx = setupTest();

  ctx.readFit.mockImplementation((request) =>
    request.hugePagesMib === 0
      ? Promise.resolve('after-sleep')
      : Promise.reject(
          new RefusalError(
            buildHugePoolRefusal({ totalMib: 256, committedMib: 0, requestedMib: 1024 }),
          ),
        ),
  );

  const answer = await readColdVMFit(ctx.deps, { name: 'dev', memoryMib: 512, maxMemoryMib: 1024 });

  expect(answer).toBe('after-sleep');

  expect(ctx.readFit.mock.calls).toStrictEqual([
    [
      {
        priorityName: 'dev',
        reserveMib: 256,
        memoryMib: 1024,
        hugePagesMib: 1024,
        elasticPoolMib: 512,
      },
    ],
    [{ priorityName: 'dev', reserveMib: 256, memoryMib: 1024, hugePagesMib: 0 }],
  ]);
});

test('it asks once when the host is short of memory outside the pool', async () => {
  const ctx = setupTest();

  const refusal = new RefusalError(
    buildRamBudgetRefusal({ budgetMib: 800, usedMib: 600, requestedMib: 256, protected: [] }),
  );

  ctx.readFit.mockImplementation(() => Promise.reject(refusal));

  const answer = readColdVMFit(ctx.deps, { name: 'dev', memoryMib: 512, maxMemoryMib: 1024 });

  await expect(answer).rejects.toBe(refusal);

  expect(ctx.readFit).toHaveBeenCalledTimes(1);
});

test('it refuses pool pages on a host with no userfaultfd device', async () => {
  const ctx = setupTest();

  const answer = readColdVMFit(
    { ...ctx.deps, probeUffdDevice: () => false },
    { name: 'dev', memoryMib: 512, maxMemoryMib: 512 },
  );

  await expect(answer).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  expect(ctx.readFit).not.toHaveBeenCalled();
});
