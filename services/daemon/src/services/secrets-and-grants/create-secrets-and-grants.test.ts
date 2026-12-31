import { expect, mock, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubLiveGuard } from '../../test-utils/platform/build-stub-live-guard';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test("it throws when grants are applied inside a secret's queue", async () => {
  const ctx = await setupTest();

  const live = buildStubLiveGuard();
  const follow = mock(() => Promise.resolve());

  ctx.secrets.followGrants(follow);

  // the service runs the caller's check while it holds the secret's queue
  const adding = ctx.secrets.addSecret(
    { name: 'gh', kind: 'github', value: 'sk-synthetic-queue' },
    async (queries) => {
      await ctx.secrets.applyGrants();

      return live.guard(queries);
    },
  );

  await expect(adding).rejects.toThrow("Grants are applied inside a secret's queue");

  expect(follow).not.toHaveBeenCalled();
});

test("it applies grants for work that a secret's queue started and has ended", async () => {
  const ctx = await setupTest();

  const live = buildStubLiveGuard();
  const follow = mock(() => Promise.resolve());
  const ended = Promise.withResolvers<void>();
  const late: Promise<void>[] = [];

  ctx.secrets.followGrants(follow);

  const applyLater = async (): Promise<void> => {
    await ended.promise;

    await ctx.secrets.applyGrants();
  };

  await ctx.secrets.addSecret(
    { name: 'gh', kind: 'github', value: 'sk-synthetic-queue' },
    (queries) => {
      late.push(applyLater());

      return live.guard(queries);
    },
  );

  ended.resolve();

  await Promise.all(late);

  expect(follow).toHaveBeenCalledTimes(1);
});

test('it calls the followers every 60 s, also when no grant changed', async () => {
  const ctx = await setupTest();

  const follow = mock(() => Promise.resolve());

  ctx.secrets.followGrants(follow);

  const before = ctx.tickers.readDelays()['secrets-and-grants.grants'];

  await ctx.tickers.fire('secrets-and-grants.grants');

  const after = ctx.tickers.readDelays()['secrets-and-grants.grants'];

  expect({ before, after }).toStrictEqual({ before: 60_000, after: 60_000 });
  expect(follow).toHaveBeenCalledTimes(1);
});

test("it lists each variable of an imp's grants once, and none for an imp with no grant", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });
  const bare = await createReadyImp(ctx.client, { name: 'bare' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-list' });
  await ctx.client.secrets.add({ name: 'claude', kind: 'anthropic', value: 'sk-synthetic-list' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev', secret: 'claude' });

  const granted = await ctx.secrets.listVariables(dev.id);
  const none = await ctx.secrets.listVariables(bare.id);

  expect(granted).toIncludeSameMembers(['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY']);
  expect(none).toBeNull();
});
