import { expect, mock, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../core/tables/types';
import { readImpByName } from '../platform/db/list-imps';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { createTestBackground } from '../test-utils/platform/create-test-background';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { createSshDeps } from './create-ssh-deps';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');

  const answerUnexpected = mock(() => Promise.reject(new Error('Unexpected call.')));

  const deps = createSshDeps(
    { db: harness.db, readViewImps: harness.impd.tableCore.readViewImps },
    { background: createTestBackground(), clock: { now: Date.now, schedule: () => () => {} } },
    {
      clients: {
        access: {
          checkImp: () => answerUnexpected,
          checkHost: () => answerUnexpected,
          readCaller: answerUnexpected,
          recordCall: () => {},
        },
        openProgram: answerUnexpected,
        checkStoredImp: answerUnexpected,
      },
      runtime: {
        openGuest: harness.imps.openGuest,
        findPaths: (id) => buildTestVmPaths(harness.dataDir, id),
      },
      keys: {
        tokens: { findSshKey: () => null },
        authorizedKeys: null,
        revocations: { readSignal: () => new AbortController().signal },
        hostId: 'test',
      },
    },
  );

  return Object.assign(harness, { deps });
}

test('#openAccept refuses a client of a sleeping imp, and leaves the imp asleep', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const answer = await ctx.deps.openAccept(
    { principal: buildMockPrincipal(), ended: new AbortController().signal },
    { id: toTagged<ImpID>(imp.id), by: 'impd' },
    { listenerID: 'gone', id: 1 },
  );

  const after = await readImpByName(ctx.db, 'dev');

  expect(answer).toMatchObject({ kind: 'refused', code: 'INVALID_STATE' });
  expect(after?.state).toBe('sleeping');
});
