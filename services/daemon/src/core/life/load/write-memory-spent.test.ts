import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readNextBootCause } from '../../../platform/db/list-cold-boots';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildSleepTag } from '../../../vm/sleep/build-sleep-tag';
import { readTaggedArtifact } from '../../../vm/storage/artifacts/read-tagged-artifact';
import { writeMemorySpent } from './write-memory-spent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');

  // the memory that the imp sleeps on, and why its next boot is a cold one
  const readMemory = async (impID: string) => {
    const tagged = await readTaggedArtifact(harness.db, buildSleepTag(impID));
    const nextBootCause = await readNextBootCause(harness.db, impID);

    return { tagged: tagged?.id, nextBootCause };
  };

  return Object.assign(harness, { readMemory });
}

test('it takes the memory of a sleeping imp and makes its next boot a cold one', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const before = await ctx.readMemory(imp.id);

  const artifactID = before.tagged;

  invariant(artifactID !== undefined);

  await withImpTransaction(ctx.db, (trx, at) =>
    writeMemorySpent(trx, { impID: imp.id, artifactID, at }),
  );

  const after = await ctx.readMemory(imp.id);

  expect(after).toStrictEqual({ tagged: undefined, nextBootCause: 'wake_fallback' });
});

test('it takes memory that the same wake took before a restart', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const before = await ctx.readMemory(imp.id);

  const artifactID = before.tagged;

  invariant(artifactID !== undefined);

  await withImpTransaction(ctx.db, (trx, at) =>
    writeMemorySpent(trx, { impID: imp.id, artifactID, at }),
  );

  await withImpTransaction(ctx.db, (trx, at) =>
    writeMemorySpent(trx, { impID: imp.id, artifactID, at }),
  );

  const after = await ctx.readMemory(imp.id);

  expect(after).toStrictEqual({ tagged: undefined, nextBootCause: 'wake_fallback' });
});

test('it refuses memory that the imp does not sleep on, and changes nothing', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const before = await ctx.readMemory(imp.id);

  await expect(
    withImpTransaction(ctx.db, (trx, at) =>
      writeMemorySpent(trx, { impID: imp.id, artifactID: 'sl-older', at }),
    ),
  ).rejects.toThrow('changed while its wake ran');

  const after = await ctx.readMemory(imp.id);

  expect(after).toStrictEqual(before);
});
