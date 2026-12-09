import { expect, test } from 'bun:test';
import { readImpByName } from '../../platform/db/list-imps';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';

function setupTest() {
  return setupMoveHosts({
    source: { env: { IMP_MOVE_SETS: 'true' } },
    target: { env: { IMP_MOVE_SETS: 'true' } },
    moveTimeoutMs: 30_000,
  });
}

test('it moves a stopped imp over a set to a trusted host', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'dev',
    image,
    diskMib: 1,
  });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const sent = await ctx.sourceApp.client.moves.send({
    name: 'dev',
    to: ctx.targetIssuer,
  });

  const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
  const left = await readImpByName(ctx.source.db, 'dev');
  const tickets = await listMoveTickets(ctx.target.db);

  expect(sent).toStrictEqual({
    ticketId: expect.any(String),
    phase: 'committed',
  });

  expect(moved).toMatchObject({ id: created.id, state: 'stopped' });
  expect(left).toBeUndefined();
  expect(tickets).toStrictEqual([]);
});
