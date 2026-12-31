import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { buildMockTemplateWakeParams } from '../../../test-utils/vm/build-mock-template-wake-params';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { BOOT_KIND } from '../../../vm/runtime/boot-params';
import { TEMPLATE_RESTORE_KIND, WAKE_KIND } from '../../../vm/runtime/wake-params';
import { readBootedVmIds } from './read-booted-vm-ids';

test('it returns the VM of each boot and each boot template restore, open or ended, and no wake', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: BOOT_KIND,
    params: { vmId: 'v_boot' },
    targetId: 'imp-boot',
    state: 'queued',
    nowMs: 1000,
  });

  await seedOperation(ctx.db, {
    kind: TEMPLATE_RESTORE_KIND,
    params: buildMockTemplateWakeParams({ impId: 'imp-restored', vmId: 'v_restored' }),
    targetId: 'imp-restored',
    state: 'ended',
    nowMs: 2000,
  });

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: 'imp-woken', vmId: 'v_woken' }),
    targetId: 'imp-woken',
    state: 'ended',
    nowMs: 3000,
  });

  const booted = await readBootedVmIds(ctx.db);

  expect([...booted].toSorted()).toStrictEqual(['v_boot', 'v_restored']);
});
