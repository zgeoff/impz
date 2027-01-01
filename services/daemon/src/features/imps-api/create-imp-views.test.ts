import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { createTestAccess } from '../../test-utils/identity/create-test-access';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { createImpViews } from './create-imp-views';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const access = createTestAccess({ db: harness.db });

  return {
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
      readFields: null,
    }),
  };
}

test('it refuses an imp that left the reader’s project after the work on it ended', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'ash', project: 'garden' });

  const original = ctx.toSeenImp(imp);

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
