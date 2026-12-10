import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { readImpByName } from '../../platform/db/list-imps';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { runSql } from '../platform/run-sql';
import { buildMockMoveTicketRow } from './build-mock-move-ticket-row';
import { createUbuntuImage, setupMoveHosts } from './create-move-hosts';
import { requireOneMoveOwner } from './require-one-move-owner';

async function setupTest() {
  const hosts = await setupMoveHosts({
    source: { env: { IMP_MOVE_SETS: 'true' } },
    target: { env: { IMP_MOVE_SETS: 'true' } },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  return {
    ...hosts,
    requireOwner: () => requireOneMoveOwner(hosts.source, hosts.target, 'dev'),
  };
}

test('#requireOneMoveOwner passes for an imp on one host with its files', async () => {
  const ctx = await setupTest();

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner passes for an imp that a move over a set took to the other host', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner refuses an imp that is runnable on both hosts', async () => {
  const ctx = await setupTest();

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.targetApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  expect(ctx.requireOwner()).rejects.toThrow('dev is runnable on source and target');
});

test('#requireOneMoveOwner refuses an imp whose files no host has', async () => {
  const ctx = await setupTest();
  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  rmSync(ctx.source.storage.resolveImpPaths(created.id).disk);

  expect(ctx.requireOwner()).rejects.toThrow('no host has the files of dev');
});

test('#requireOneMoveOwner refuses a ticket that no live operation names', async () => {
  const ctx = await setupTest();

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await writeMoveTicket(
    ctx.target.db,
    buildMockMoveTicketRow({ id: 'stray', kind: 'set', name: 'dev' }),
  );

  expect(ctx.requireOwner()).rejects.toThrow(
    'target keeps the ticket stray that no live operation names',
  );
});

test('#requireOneMoveOwner refuses a set index that no live send ticket names', async () => {
  const ctx = await setupTest();

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await runSql(
    ctx.source.db,
    "INSERT INTO set_indexes (name, holder, digest, index_json, created_at) VALUES ('move/stray', 'set:move/stray', 'sha256:x', '{}', 0)",
  );

  expect(ctx.requireOwner()).rejects.toThrow(
    'source keeps the set move/stray that no live send ticket names',
  );
});

test('#requireOneMoveOwner refuses a hold that no set or ticket names', async () => {
  const ctx = await setupTest();
  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  const imp = await readImpByName(ctx.source.db, 'dev');

  await runSql(
    ctx.source.db,
    "INSERT INTO artifact_holders (artifact_id, holder) SELECT id, 'set:move/stray' FROM artifacts LIMIT 1",
  );

  expect(imp?.id).toBe(created.id);

  expect(ctx.requireOwner()).rejects.toThrow(
    'source keeps the hold set:move/stray that nothing names',
  );
});

test('#requireOneMoveOwner refuses an operation hold that no open operation names', async () => {
  const ctx = await setupTest();

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await runSql(
    ctx.target.db,
    "INSERT INTO artifact_holders (artifact_id, holder) SELECT id, 'operation:gone' FROM artifacts LIMIT 1",
  );

  expect(ctx.requireOwner()).rejects.toThrow(
    'target keeps the hold operation:gone that nothing names',
  );
});
