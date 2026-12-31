import { expect, test } from 'bun:test';
import { readImpById } from '../platform/db/list-imps';
import { ImpdError } from '../platform/errors/impd-error';
import { buildMockSlotLease } from '../test-utils/host-net/build-mock-slot-lease';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedImpTrustPending } from '../test-utils/platform/seed-imp-trust-pending';
import { seedRunningImp } from '../test-utils/platform/seed-running-imp';
import type { BrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import { buildNetworkStartParts } from './build-network-start-parts';

async function setupTest() {
  const database = await createTestDatabase();

  const calls: string[] = [];

  const answers: { env: BrokerExecEnv; prepare: Error | null } = {
    env: { kind: 'ungranted' },
    prepare: null,
  };

  const parts = buildNetworkStartParts({
    db: database.db,
    egress: {
      prepareSlot: () =>
        answers.prepare === null ? Promise.resolve() : Promise.reject(answers.prepare),
      releaseSlot: (slot) => {
        calls.push(`rules of slot ${String(slot)}`);

        return Promise.resolve();
      },
      flushFlows: (address) => {
        calls.push(`flows of ${address}`);

        return Promise.resolve();
      },
      drainResolver: (lease) => {
        calls.push(`queries of ${lease.leaseId}`);

        return Promise.resolve();
      },
    },
    broker: {
      readExecEnv: () => Promise.resolve(answers.env),
      drainSource: (address) => {
        calls.push(`connections of ${address}`);

        return Promise.resolve();
      },
      forgetLease: (lease) => {
        calls.push(`trust of ${lease.leaseId} ${lease.impId}`);

        return Promise.resolve();
      },
    },
    dialImp: () => ({ connect: () => Promise.reject(new Error('no dial')) }),
    proxyHolder: {
      proxy: {
        closeSlot: (slot) => {
          calls.push(`listeners of slot ${String(slot)}`);

          return Promise.resolve();
        },
      },
    },
  });

  return {
    db: database.db,
    calls,
    answers,
    findPart: (name: string) => parts.find((part) => part.name === name),
  };
}

test('it refuses a start whose network policy impd cannot enforce', async () => {
  const ctx = await setupTest();

  ctx.answers.prepare = new ImpdError('PRECONDITION_FAILED', { message: 'No default route.' });

  const answer = await ctx
    .findPart('network-policy')
    ?.hooks?.beforeStart?.({ id: 'imp-1', name: 'ash' }, new AbortController().signal);

  expect(answer).toStrictEqual({
    kind: 'refused',
    code: 'PRECONDITION_FAILED',
    message: 'No default route.',
  });
});

test('it gives a start no answer when the rules of its slot fail to load', async () => {
  const ctx = await setupTest();

  ctx.answers.prepare = new Error('nft exited 1');

  const asked = ctx
    .findPart('network-policy')
    ?.hooks?.beforeStart?.({ id: 'imp-1', name: 'ash' }, new AbortController().signal);

  await expect(asked).rejects.toThrow('nft exited 1');
});

test('it clears the pending trust of a guest once the broker’s CA is in it', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await seedImpTrustPending(ctx, imp.id);

  await ctx
    .findPart('broker')
    ?.hooks?.afterStart?.(
      { id: imp.id, name: imp.name, vmId: 'v_active' },
      new AbortController().signal,
    );

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.isTrustPending).toBe(false);
});

test('it keeps the trust pending when the broker’s CA does not get into the guest', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await seedImpTrustPending(ctx, imp.id);

  ctx.answers.env = { kind: 'untrusted', detail: 'exited 127' };

  const told = ctx
    .findPart('broker')
    ?.hooks?.afterStart?.(
      { id: imp.id, name: imp.name, vmId: 'v_active' },
      new AbortController().signal,
    );

  await expect(told).rejects.toThrow('exited 127');

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.isTrustPending).toBe(true);
});

test('it keeps the trust pending for a guest that a later one replaced', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await seedImpTrustPending(ctx, imp.id);

  await ctx
    .findPart('broker')
    ?.hooks?.afterStart?.(
      { id: imp.id, name: imp.name, vmId: 'v_gone' },
      new AbortController().signal,
    );

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.isTrustPending).toBe(true);
});

test.each([
  {
    part: 'network-policy',
    outsideIp6: null,
    expected: ['rules of slot 4', 'flows of 10.66.0.18', 'queries of lease-9'],
  },
  {
    part: 'network-policy',
    outsideIp6: 'fd00::12',
    expected: ['rules of slot 4', 'flows of 10.66.0.18', 'flows of fd00::12', 'queries of lease-9'],
  },
  {
    part: 'broker',
    outsideIp6: null,
    expected: ['connections of 10.66.0.18', 'trust of lease-9 imp-9'],
  },
  { part: 'wake-proxy', outsideIp6: null, expected: ['listeners of slot 4'] },
])('it lets go of what $part keeps for a slot, with the IPv6 address $outsideIp6', async (row) => {
  const ctx = await setupTest();

  await ctx.findPart(row.part)?.hooks?.afterSlotFreed?.(
    buildMockSlotLease({
      slot: 4,
      impId: 'imp-9',
      leaseId: 'lease-9',
      outsideIp: '10.66.0.18',
      outsideIp6: row.outsideIp6,
    }),
    new AbortController().signal,
  );

  expect(ctx.calls).toStrictEqual([...row.expected]);
});
