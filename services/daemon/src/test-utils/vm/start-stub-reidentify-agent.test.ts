import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendPing, sendReidentify } from '../../vm/agent-client/send-agent-request';
import { dialStubAgent } from './dial-stub-agent';
import { startStubReidentifyAgent } from './start-stub-reidentify-agent';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'stub-reidentify-agent-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { vsockPath: join(directory, 'v.sock') };
}

test('it answers a new claim ID with a new boot ID, and reports it in the pings that follow', async () => {
  const ctx = await setupTest();

  const agent = await startStubReidentifyAgent(ctx.vsockPath, {
    knowsReidentify: true,
  });

  const before = await sendPing(dialStubAgent(ctx.vsockPath));

  const answered = await sendReidentify(dialStubAgent(ctx.vsockPath), {
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: false,
    seed: new Uint8Array(64),
  });

  const after = await sendPing(dialStubAgent(ctx.vsockPath));

  expect({
    before: before.bootId,
    answered,
    after: after.bootId,
    claims: agent.claims,
  }).toStrictEqual({
    before: 'boot-0',
    answered: 'boot-1',
    after: 'boot-1',
    claims: ['claim-1'],
  });
});

test('it answers a repeat of a claim ID with the first answer and takes no new identity', async () => {
  const ctx = await setupTest();

  const agent = await startStubReidentifyAgent(ctx.vsockPath, {
    knowsReidentify: true,
  });

  const first = await sendReidentify(dialStubAgent(ctx.vsockPath), {
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: false,
    seed: new Uint8Array(64),
  });

  const repeated = await sendReidentify(dialStubAgent(ctx.vsockPath), {
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: false,
    seed: new Uint8Array(64),
  });

  const ping = await sendPing(dialStubAgent(ctx.vsockPath));

  expect({
    first,
    repeated,
    pinged: ping.bootId,
    claims: agent.claims,
  }).toStrictEqual({
    first: 'boot-1',
    repeated: 'boot-1',
    pinged: 'boot-1',
    claims: ['claim-1'],
  });
});

test('it answers a reidentify with UNKNOWN_OP as an agent of 0.21.0', async () => {
  const ctx = await setupTest();

  const agent = await startStubReidentifyAgent(ctx.vsockPath, {
    knowsReidentify: false,
  });

  const [sent] = await Promise.allSettled([
    sendReidentify(dialStubAgent(ctx.vsockPath), {
      claimId: 'claim-1',
      hostname: 'forked',
      machineId: 'ab'.repeat(16),
      isHostKeyReset: false,
      seed: new Uint8Array(64),
    }),
  ]);

  expect({ sent, claims: agent.claims }).toMatchObject({
    sent: { status: 'rejected', reason: { code: 'AGENT_OUTDATED' } },
    claims: [],
  });
});
