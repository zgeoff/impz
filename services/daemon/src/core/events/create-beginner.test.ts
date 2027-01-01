import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../tables/refused';
import { createBeginner } from './create-beginner';

function setupTest() {
  const beginner = createBeginner();
  const caller = { iss: 'host:test', sub: 'token:dev' };

  return {
    beginner,
    caller,
    begin: async <T>(work: () => Promise<T>) => {
      const begun = await beginner.begin(caller, work);

      invariant(!isRefused(begun));

      return begun;
    },
  };
}

test('it answers with the first operation that the work stores while the work goes on', async () => {
  const ctx = setupTest();
  const gate = Promise.withResolvers<void>();

  const begun = await ctx.begin(async () => {
    ctx.beginner.noteStored('first');
    ctx.beginner.noteStored('second');

    await gate.promise;

    return 'slept';
  });

  gate.resolve();

  const ended = await begun.ended;

  expect([begun.operationID, ended]).toStrictEqual(['first', 'slept']);
});

test('it answers once work that stores nothing has ended', async () => {
  const ctx = setupTest();

  const begun = await ctx.begin(() => Promise.resolve('as it was'));
  const ended = await begun.ended;

  expect([begun.operationID, ended]).toStrictEqual([null, 'as it was']);
});

test('it passes on the refusal of work that stored nothing', async () => {
  const ctx = setupTest();
  const refusal = buildRefused('CONFLICT', 'Another call holds the imp.');

  const begun = await ctx.beginner.begin(ctx.caller, () => Promise.resolve(refusal));

  expect(begun).toBe(refusal);
});

test('it throws the error of work that stored nothing', async () => {
  const ctx = setupTest();

  await expect(ctx.begin(() => Promise.reject(new Error('no room')))).rejects.toThrow('no room');
});

test('it names the caller to the work, and to nothing that runs outside it', async () => {
  const ctx = setupTest();

  const begun = await ctx.begin(() => Promise.resolve(ctx.beginner.readStarter()));
  const inside = await begun.ended;

  expect([inside, ctx.beginner.readStarter()]).toStrictEqual([ctx.caller, null]);
});

test('it no longer names the caller to a timer that the work left behind', async () => {
  const ctx = setupTest();
  const later = Promise.withResolvers<void>();
  const read = Promise.withResolvers<unknown>();

  await ctx.begin(() => {
    setImmediate(async () => {
      await later.promise;

      read.resolve(ctx.beginner.readStarter());
    });

    return Promise.resolve('done');
  });

  later.resolve();

  await expect(read.promise).resolves.toBeNull();
});

test('it keeps two beginners apart', async () => {
  const ctx = setupTest();
  const other = createBeginner();

  const begun = await ctx.begin(() => {
    other.noteStored('job');

    return Promise.resolve(other.readStarter());
  });

  const inside = await begun.ended;

  expect([begun.operationID, inside]).toStrictEqual([null, null]);
});

test('#waitForWork lasts until the work behind the operation has ended, failed work included', async () => {
  const ctx = setupTest();
  const gate = Promise.withResolvers<string>();
  const ends: string[] = [];

  await ctx.begin(() => {
    ctx.beginner.noteStored('job');

    return gate.promise;
  });

  const waiting = (async () => {
    await ctx.beginner.waitForWork('job');

    ends.push('work');
  })();

  await ctx.beginner.waitForWork('another job');

  ends.push('another job');
  gate.reject(new Error('it broke'));

  await waiting;

  expect(ends).toStrictEqual(['another job', 'work']);
});
