import { expect, test } from 'bun:test';
import { readImpByName } from '../../platform/db/list-imps';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import { seedImpMoveTicket } from '../../test-utils/platform/seed-imp-move-ticket';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';

async function setupTest() {
  const ctx = await setupMoveHosts();

  await createUbuntuImage(ctx.target);

  return ctx;
}

test('it removes at start a receiving imp whose ticket is gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.target.imps.createImp({
    name: 'dev',
    image: await ctx.target.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await ctx.targetApp.client.imps.stop({ name: 'dev' });

  await updateImpMove(ctx.target.db, created.id, 'receiving');
  await seedImpMoveTicket(ctx.target, created.id, 'a-ticket-no-host-has');

  await ctx.target.restartImpd();
  await ctx.target.moves.waitForRecovery();

  const imp = await readImpByName(ctx.target.db, 'dev');

  expect(imp).toBeUndefined();
});
