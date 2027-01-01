import { expect, mock, onTestFinished, test } from 'bun:test';
import { FRAME_TYPES, ListeningSchema, OKSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import { readImpByName } from '../platform/db/list-imps';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { createTestBackground } from '../test-utils/platform/create-test-background';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { readVmIdentity, writeVmIdentity } from '../vm/sleep/vm-identity';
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

test('#openAccept refuses a client of a listener from before a sleep and a wake, and asks nothing of the new VM', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const caller = { principal: buildMockPrincipal(), ended: new AbortController().signal };
  const ask = { id: toTagged<ImpID>(imp.id), by: 'impd' } as const;
  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.9.0' });

  await startStubAgent(paths.vsockSocket, (socket) => {
    socket.write(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, { ok: true, listener: 'ab' }),
    );
  });

  const listener = await ctx.deps.openListener(caller, ask, { network: 'ssh-agent' });

  invariant(!isRefused(listener));

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const agent = await startStubAgent(paths.vsockSocket, (socket) => {
    socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
  });

  const answer = await ctx.deps.openAccept(caller, ask, { listenerID: listener.id, id: 1 });

  expect(answer).toStrictEqual(
    buildRefused('NOT_FOUND', 'the listener is gone from this guest; listen again'),
  );

  expect(agent.received).toStrictEqual([]);
});
