import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiskBudget } from '../../core/files/disk-budget';
import { buildStubTemplateVm } from './build-stub-template-vm';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'stub-template-vm-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const diskBudget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }) },
    reserveBytes: null,
  });

  const plan = { vmID: 'v_fern', vcpus: 1, memoryMib: 512, pages: 'host' } as const;

  return { directoryPath: directory, diskBudget, plan };
}

test('it writes the memory files into the folder of the plan', async () => {
  const ctx = await setupTest();

  const vm = buildStubTemplateVm(ctx.diskBudget);
  const folder = join(ctx.directoryPath, 'snapshot');

  await vm.buildVm({ ...ctx.plan, folder });

  const vmstate = await readFile(join(folder, 'vmstate'), 'utf8');
  const mem = await readFile(join(folder, 'mem'), 'utf8');

  expect({ vmstate, mem }).toStrictEqual({ vmstate: 'vmstate', mem: 'mem' });
});

test('it records each plan it boots, in order', async () => {
  const ctx = await setupTest();

  const vm = buildStubTemplateVm(ctx.diskBudget);
  const first = { ...ctx.plan, folder: join(ctx.directoryPath, 'a') };
  const second = { ...ctx.plan, folder: join(ctx.directoryPath, 'b') };

  await vm.buildVm(first);
  await vm.buildVm(second);

  expect(vm.builds).toStrictEqual([first, second]);
});

test('it records the disk room the budget holds while a build runs', async () => {
  const ctx = await setupTest();

  const vm = buildStubTemplateVm(ctx.diskBudget);
  const plan = { ...ctx.plan, folder: join(ctx.directoryPath, 'a') };

  await ctx.diskBudget.withRoom(64 * 1024 ** 2, () => vm.buildVm(plan));
  await vm.buildVm(plan);

  expect(vm.pendingAtBuild).toStrictEqual([64 * 1024 ** 2, 0]);
});
