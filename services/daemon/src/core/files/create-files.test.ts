import { expect, test } from 'bun:test';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { createTransactions } from '../tables/create-transactions';
import { createFiles } from './create-files';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const transactions = createTransactions(ctx.db);

  return { ...ctx, files: createFiles(transactions), transact: transactions.transact };
}

test('it assigns a label once when two transactions take it for different files', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of ash');

  const first = await ctx.seed.migratedArtifact();
  const second = await ctx.seed.migratedArtifact();

  const hold = { holder: 'checkpoints:ash', label: 'before-upgrade' };

  const results = await Promise.all([
    ctx.transact((trx) => ctx.files.holdFiles(trx, first.id, hold)),
    ctx.transact((trx) => ctx.files.holdFiles(trx, second.id, hold)),
  ]);

  expect(results).toIncludeSameMembers([
    null,
    {
      kind: 'refused',
      code: 'LABEL_TAKEN',
      message: 'This holder already uses label before-upgrade.',
    },
  ]);
});

test('it treats a second hold of the same files and label as a success', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of ash');

  const artifact = await ctx.seed.migratedArtifact();

  const hold = { holder: 'checkpoints:ash', label: '' };

  await ctx.transact((trx) => ctx.files.holdFiles(trx, artifact.id, hold));

  const result = await ctx.transact((trx) => ctx.files.holdFiles(trx, artifact.id, hold));

  expect(result).toBeNull();
});

test('it refuses a hold on missing files', async () => {
  const ctx = await setupTest();

  const result = await ctx.transact((trx) =>
    ctx.files.holdFiles(trx, 'missing', { holder: 'checkpoints:ash' }),
  );

  expect(result).toMatchObject({ code: 'FILES_MISSING' });
});

test('it refuses a hold on files that are being removed', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of ash');

  const artifact = await ctx.seed.removingArtifact();

  const result = await ctx.transact((trx) =>
    ctx.files.holdFiles(trx, artifact.id, { holder: 'checkpoints:ash', label: 'too-late' }),
  );

  expect(result).toMatchObject({ code: 'FILES_REMOVING' });
});

test('it moves a label in the same transaction and the existing tag reader sees it', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of ash');

  const first = await ctx.seed.migratedArtifact();
  const second = await ctx.seed.migratedArtifact();

  const tag = { scope: { imp: 'ash' }, name: 'before-upgrade' };
  const hold = { holder: 'imp:ash', label: tag.name };

  await ctx.artifacts.holdArtifact(first.id, { tag });

  const result = await ctx.transact(async (trx) => {
    await ctx.files.dropFiles(trx, hold, first.id);

    return ctx.files.holdFiles(trx, second.id, hold);
  });

  expect({ result, artifact: await ctx.artifacts.readTagged(tag) }).toStrictEqual({
    result: null,
    artifact: second,
  });
});

test('it keeps the old label when its replacement is refused', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of ash');

  const artifact = await ctx.seed.migratedArtifact();

  const tag = { scope: { imp: 'ash' }, name: 'before-upgrade' };
  const hold = { holder: 'imp:ash', label: tag.name };

  await ctx.artifacts.holdArtifact(artifact.id, { tag });

  const result = await ctx.transact(async (trx) => {
    await ctx.files.dropFiles(trx, hold, artifact.id);

    return ctx.files.holdFiles(trx, 'missing', hold);
  });

  expect({ result, artifact: await ctx.artifacts.readTagged(tag) }).toStrictEqual({
    result: { kind: 'refused', code: 'FILES_MISSING', message: 'Files missing are missing.' },
    artifact,
  });
});

test('it releases a holder on one file and a different holder still keeps that file', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of ash');

  const first = await ctx.seed.migratedArtifact();
  const second = await ctx.seed.migratedArtifact();

  const hold = { holder: 'checkpoints:ash' };

  await ctx.transact(async (trx) => {
    await ctx.files.holdFiles(trx, first.id, hold);
    await ctx.files.holdFiles(trx, second.id, hold);
    await ctx.files.holdFiles(trx, first.id, { ...hold, label: 'before-upgrade' });
    await ctx.files.holdFiles(trx, first.id, { holder: 'pin:owner', label: 'reserved' });
  });

  await ctx.transact((trx) => ctx.files.dropFiles(trx, hold, first.id));

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select(['holder', 'label', 'artifact_id'])
    .where('holder', '!=', 'pin:migrated')
    .orderBy('holder')
    .execute();

  expect(holds).toStrictEqual([
    { holder: 'checkpoints:ash', label: null, artifact_id: second.id },
    { holder: 'pin:owner', label: 'reserved', artifact_id: first.id },
  ]);
});
