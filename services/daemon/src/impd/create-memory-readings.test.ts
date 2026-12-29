import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpById } from '../platform/db/list-imps';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { readGroupRecord } from '../vm/backends/firecracker/group-record';
import { BOOT_KIND, BootParamsSchema } from '../vm/runtime/boot-params';
import { TEMPLATE_RESTORE_KIND, WAKE_KIND, WakeParamsSchema } from '../vm/runtime/wake-params';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await ctx.createTestImage('base');

  const admit = spyOn(ctx.governor, 'admit');

  onTestFinished(() => {
    admit.mockRestore();
  });

  const create = (name: string) =>
    createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 512, image: 'base' });

  const readIDs = async (id: string) => {
    const row = await readImpById(ctx.db, id);

    const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, id));

    const inventory = await ctx.impd.governed.readVmInventory();

    const guest = inventory.find((vm) => vm.imp?.id === id);

    return { row: row?.vmId, group: group?.vmId, measured: guest?.vmID };
  };

  return Object.assign(ctx, { admit, create, readIDs });
}

test('it admits the exact VM it records and measures on a kernel boot and a later wake', async () => {
  const ctx = await setupTest();
  const made = await ctx.create('elm');
  const [boot] = await readOperationsOfKind(ctx.db, BOOT_KIND);

  const original = BootParamsSchema.parse(boot?.params);

  const before = await ctx.readIDs(made.id);

  expect(before).toStrictEqual({
    row: original.vmId,
    group: original.vmId,
    measured: original.vmId,
  });

  await ctx.client.imps.sleep({ name: 'elm' });

  const sleeping = await ctx.impd.governed.readVmInventory();

  expect(sleeping).toBeEmpty();

  await ctx.client.imps.wake({ name: 'elm' });

  const [wake] = await readOperationsOfKind(ctx.db, WAKE_KIND);

  const replacement = WakeParamsSchema.parse(wake?.params);

  const after = await ctx.readIDs(made.id);

  expect(after).toStrictEqual({
    row: replacement.vmId,
    group: replacement.vmId,
    measured: replacement.vmId,
  });

  expect(replacement.vmId).not.toBe(original.vmId);

  expect(ctx.admit.mock.calls.map(([request]) => request.vmId)).toStrictEqual([
    original.vmId,
    replacement.vmId,
  ]);
});

test('it starts a distinct kernel VM when the admitted template restore fails', async () => {
  const ctx = await setupTest();

  const templates = ctx.imps.bootTemplates;

  invariant(templates);

  await templates.buildTemplate({ vcpus: 1, memoryMib: 512 });

  ctx.fake.queue('restore', 'fail');

  const made = await ctx.create('ash');
  const [restore] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

  const failed = WakeParamsSchema.parse(restore?.params);

  const [boot] = await readOperationsOfKind(ctx.db, BOOT_KIND);

  const next = BootParamsSchema.parse(boot?.params);

  const ids = await ctx.readIDs(made.id);

  expect(
    ctx.admit.mock.calls.map(([request]) => request).filter((request) => request.id === made.id),
  ).toMatchObject([{ vmId: failed.vmId }]);

  expect(next.vmId).not.toBe(failed.vmId);
  expect(ids).toStrictEqual({ row: next.vmId, group: next.vmId, measured: next.vmId });
});
