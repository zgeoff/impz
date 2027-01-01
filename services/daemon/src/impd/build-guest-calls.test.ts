import { expect, onTestFinished, test } from 'bun:test';
import { FRAME_TYPES, OKSchema, decodeJsonPayload, encodeMessageFrame } from '@impz/agent-protocol';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { isRefused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { readVmIdentity, writeVmIdentity } from '../vm/sleep/vm-identity';
import { buildGuestCalls } from './build-guest-calls';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  await harness.createTestImage('ubuntu');

  // an open guest whose agent reports the version
  const openGuest = async (agentVersion: string) => {
    const imp = await harness.imps.createImp({ name: 'dev' });

    const paths = buildTestVmPaths(harness.dataDir, imp.id);
    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, agentVersion });

    const guest = await harness.imps.openGuest(
      { kind: 'name', name: 'dev' },
      { countAs: 'ssh', mode: 'wake' },
    );

    onTestFinished(guest.end);

    const vmID = guest.imp.vmId;

    invariant(vmID !== null);

    return { ...guest, id: toTagged<ImpID>(imp.id), vmID };
  };

  const calls = buildGuestCalls((id) => buildTestVmPaths(harness.dataDir, id));

  return { stack, dataDir: harness.dataDir, calls, openGuest };
}

test('#dial refuses a unix socket dial on an agent from before 0.6.0', async () => {
  const ctx = await setupTest();
  const guest = await ctx.openGuest('0.5.0');
  const answer = await ctx.calls.dial(guest, { network: 'unix', address: '/run/docker.sock' });

  expect(answer).toMatchObject({ kind: 'refused', code: 'AGENT_OUTDATED' });
});

test('#dial sends a tcp dial to an agent from before 0.6.0', async () => {
  const ctx = await setupTest();
  const guest = await ctx.openGuest('0.5.0');

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, guest.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.calls.dial(guest, { network: 'tcp', address: '127.0.0.1:80' });

  invariant(!isRefused(stream));

  stream.close();

  expect(agent.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'dial', network: 'tcp', address: '127.0.0.1:80' },
  ]);
});

test('#listen refuses a reverse forward on an agent from before 0.9.0', async () => {
  const ctx = await setupTest();
  const guest = await ctx.openGuest('0.8.0');
  const answer = await ctx.calls.listen(guest, { network: 'tcp', port: 3000 });

  expect(answer).toMatchObject({ kind: 'refused', code: 'AGENT_OUTDATED' });
});

test('#accept hands over a client of a listener on an agent from before 0.9.0', async () => {
  const ctx = await setupTest();
  const guest = await ctx.openGuest('0.8.0');

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, guest.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.calls.accept(guest, 'fwd1', 1);

  invariant(!isRefused(stream));

  stream.close();

  expect(agent.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'agent.accept', listener: 'fwd1', connection: 1 },
  ]);
});
