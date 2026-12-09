import { expect, test } from 'bun:test';
import { readImpById, readImpByName } from '../../platform/db/list-imps';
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

test('it moves a running imp with its project and labels, and runs it on the target only', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'dev',
    image,
    diskMib: 1,
    project: 'forge',
    labels: { team: 'blue' },
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'forge/dev', to: ctx.targetIssuer });
  const moved = await ctx.targetApp.client.imps.get({ name: 'forge/dev' });
  const left = await readImpById(ctx.source.db, created.id);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ id: created.id, project: 'forge', labels: { team: 'blue' } });
  expect(moved.move).toBeUndefined();
  expect(left).toBeUndefined();
});

test('it refuses a set whose image the target lacks, aborts it, and leaves the imp on the sender', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const image = await ctx.source.images.resolveImage('ubuntu');
  const created = await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const answer = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).then(
    () => 'sent',
    () => 'refused',
  );

  const targetImp = await readImpByName(ctx.target.db, 'dev');
  const kept = await readImpById(ctx.source.db, created.id);
  const tickets = await listMoveTickets(ctx.target.db);

  expect({ answer, moveState: kept?.moveState, targetImp, tickets }).toStrictEqual({
    answer: 'refused',
    moveState: null,
    targetImp: undefined,
    tickets: [],
  });
});

test('it refuses a move over a set when the sender has the setting off', async () => {
  const ctx = await setupMoveHosts({ target: { env: { IMP_MOVE_SETS: 'true' } } });

  await createUbuntuImage(ctx.source);

  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });

  const refused = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect(refused).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it reports moveSets in the features of a host that has the setting on', async () => {
  const ctx = await setupTest();
  const info = await ctx.sourceApp.client.system.info();

  expect(info.features?.moveSets).toBe(true);
});
