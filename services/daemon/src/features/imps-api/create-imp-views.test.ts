import { expect, onTestFinished, test } from 'bun:test';
import type { ImpAction } from '@impz/api';
import { waitForOperation } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { updateImpSettings } from '../../core/rows/update-imp-settings';
import { toStoredImp } from '../../core/write-imp/to-stored-imp';
import { buildImpSeeder } from '../../test-utils/platform/build-imp-seeder';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { createTestAccess } from '../../test-utils/services/create-test-access';
import { createImpViews } from './create-imp-views';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const access = createTestAccess({ db: harness.db });
  const client = harness.client;

  const createRunning = async (): Promise<string> => {
    await harness.createTestImage('base');

    const imp = await createReadyImp(client, { name: 'ash' });

    return imp.name;
  };

  return {
    client,
    seed: buildImpSeeder(harness),

    // Each one leaves an imp in the state, and answers with its name. Only the running one has a VM.
    createImpIn: {
      creating: async () => {
        await seedProjectImp(harness, { name: 'ash' });

        return 'ash';
      },
      running: createRunning,
      sleeping: async () => {
        const name = await createRunning();

        await client.imps.sleep({ name });

        return name;
      },

      // its VM died with nobody asking for it
      stopped: async () => {
        await harness.createTestImage('base');

        harness.fake.queue('boot', 'die');

        const creating = await client.imps.startCreate({ name: 'ash', image: 'base' });

        await waitForOperation(client, creating.id);

        return 'ash';
      },
      error: async () => {
        const name = await createRunning();

        await client.imps.stop({ name });

        harness.fake.queue('boot', 'fail');

        await toSettledResult(client.imps.start({ name }));

        return name;
      },
    },
    runAction: (action: ImpAction, name: string): Promise<unknown> =>
      match(action)
        .with('use', () => client.exec.ticket({ name }))
        .with('start', () => client.imps.start({ name }))
        .with('sleep', () => client.imps.sleep({ name }))
        .with('stop', () => client.imps.stop({ name }))
        .with('update', () => client.imps.update({ name, labels: { tier: 'green' } }))
        .with('copy', () => client.imps.fork({ source: name, name: 'oak' }))
        .with('remove', () => client.imps.remove({ name }))
        .exhaustive(),
    db: harness.db,
    imps: harness.imps,
    storage: harness.storage,
    createTestImage: harness.createTestImage,
    now: harness.now,
    buildCaller: (principal: ReturnType<typeof buildMockPrincipal>) =>
      access.buildCaller({ principal, ended: new AbortController().signal }),
    toSeenImp: harness.impd.views.toSeenImp,
    views: createImpViews({
      readBaseViews: harness.impd.views.readBaseViews,
      readViewImps: harness.impd.tableCore.readViewImps,
      findParked: () => null,
      readFields: null,
    }),
  };
}

test('it refuses an imp that left the reader’s project after the work on it ended', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'ash', project: 'garden' });

  const original = ctx.toSeenImp(toStoredImp(imp));

  const caller = ctx.buildCaller(
    buildMockPrincipal({
      revokedBy: [],
      grants: [{ scope: 'read', on: { projects: ['garden'] } }],
    }),
  );

  await updateImpSettings(ctx.db, imp.id, {
    cpu: imp.cpu,
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'studio',
  });

  const shown = await ctx.views.readCallerImp({ caller, nowMs: ctx.now() }, original, 'garden/ash');

  expect(shown).toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: 'imp garden/ash not found',
    data: { kind: 'imp', name: 'garden/ash' },
  });
});

test('it lists no copy for a caller that may grant secrets', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.runningImp({ name: 'ash' });

  const caller = ctx.buildCaller(
    buildMockPrincipal({
      revokedBy: [],
      grants: [{ scope: 'manage', on: 'all' }],
      grantable: [{ name: 'gh', generation: 'gen-gh' }],
    }),
  );

  const [shown] = await ctx.views.readCallerImps({ caller, nowMs: ctx.now() }, [
    ctx.toSeenImp(toStoredImp(imp)),
  ]);

  expect(shown?.allowedActions).toStrictEqual(['use', 'sleep', 'stop', 'update', 'remove']);
});

test('it allows nothing for an imp that somebody claims', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  await updateImpMove(ctx.db, imp.id, 'sending');

  const shown = await ctx.client.imps.get({ name: 'ash' });

  expect(shown.allowedActions).toStrictEqual([]);
});

test.each([
  ['creating', 'remove'],
  ['running', 'use'],
  ['running', 'sleep'],
  ['running', 'stop'],
  ['running', 'update'],
  ['running', 'copy'],
  ['running', 'remove'],
  ['sleeping', 'use'],
  ['sleeping', 'start'],
  ['sleeping', 'stop'],
  ['sleeping', 'update'],
  ['sleeping', 'copy'],
  ['sleeping', 'remove'],
  ['stopped', 'use'],
  ['stopped', 'start'],
  ['stopped', 'update'],
  ['stopped', 'copy'],
  ['stopped', 'remove'],
  ['error', 'use'],
  ['error', 'start'],
  ['error', 'stop'],
  ['error', 'update'],
  ['error', 'copy'],
  ['error', 'remove'],
] as const)('it lists for a %s imp the action %s, which impd then takes', async (state, action) => {
  const ctx = await setupTest();
  const name = await ctx.createImpIn[state]();
  const shown = await ctx.client.imps.get({ name });

  await ctx.runAction(action, name);

  expect([shown.state, shown.allowedActions]).toStrictEqual([
    state,
    expect.toIncludeAllMembers([action]),
  ]);
});
