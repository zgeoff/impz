import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createImage } from './create-image';
import { createImp, removeImp } from './list-imps';
import { probeBrokerSession, writeBrokerSession } from './write-broker-session';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('it keeps an earlier session that the agent still lists', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-a', listed: [] });
  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-b', listed: ['gen-a'] });

  const isKept = await probeBrokerSession(ctx.db, imp.id, 'gen-a');

  expect(isKept).toBeTrue();
});

test('it drops an earlier session that the agent no longer lists', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-a', listed: [] });
  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-b', listed: ['gen-a'] });
  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-c', listed: ['gen-b'] });

  const isKept = await probeBrokerSession(ctx.db, imp.id, 'gen-a');

  expect(isKept).toBeFalse();
});

test('it keeps the new session and the listed one', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-a', listed: [] });
  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-b', listed: ['gen-a'] });
  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-c', listed: ['gen-b'] });

  const kept = await Promise.all([
    probeBrokerSession(ctx.db, imp.id, 'gen-b'),
    probeBrokerSession(ctx.db, imp.id, 'gen-c'),
  ]);

  expect(kept).toStrictEqual([true, true]);
});

test('it removes the sessions with their imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-a', listed: [] });
  await removeImp(ctx.db, imp.id);

  const isKept = await probeBrokerSession(ctx.db, imp.id, 'gen-a');

  expect(isKept).toBeFalse();
});

test('it stamps a session with the time of the database clock', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-a', listed: [] });

  const row = await ctx.db
    .selectFrom('broker_sessions')
    .select('at')
    .where('imp_id', '=', imp.id)
    .executeTakeFirstOrThrow();

  expect(row.at).toBe(1_700_000_000_000);
});

test('it rolls back the new generation and keeps the earlier one when the open times out', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeBrokerSession(ctx.db, imp.id, { generation: 'gen-a', listed: [] });

  const controller = new AbortController();

  const db = Object.assign(
    ctx.db.withPlugin({
      transformQuery: (args) => args.node,
      transformResult: (args) => {
        controller.abort(new Error('open timed out'));

        return Promise.resolve(args.result);
      },
    }),
    { log: ctx.db.log },
  );

  await expect(
    writeBrokerSession(db, imp.id, { generation: 'gen-b', listed: [], signal: controller.signal }),
  ).rejects.toThrow('open timed out');

  const generations = await Promise.all([
    probeBrokerSession(ctx.db, imp.id, 'gen-a'),
    probeBrokerSession(ctx.db, imp.id, 'gen-b'),
  ]);

  expect(generations).toStrictEqual([true, false]);
});
