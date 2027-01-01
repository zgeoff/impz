import { expect, test } from 'bun:test';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { readImpById } from '../platform/db/list-imps';
import { buildMockSlotLease } from '../test-utils/host-net/build-mock-slot-lease';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedImpTrustPending } from '../test-utils/platform/seed-imp-trust-pending';
import { seedRunningImp } from '../test-utils/platform/seed-running-imp';
import type { BrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import { buildNetworkStartParts } from './build-network-start-parts';

async function setupTest() {
  const database = await createTestDatabase();

  const calls: string[] = [];

  const answers: { env: BrokerExecEnv; prepare: Refused | null } = {
    env: { kind: 'ungranted' },
    prepare: null,
  };

  const parts = buildNetworkStartParts({
    db: database.db,
    egress: {
      prepareSlot: () => Promise.resolve(answers.prepare),
      releaseSlot: (slot) => {
        calls.push(`rules of slot ${String(slot)}`);

        return Promise.resolve();
      },
      flushFlows: (lease) => {
        calls.push(`flows of ${lease.outsideIp} and ${String(lease.outsideIp6)}`);

        return Promise.resolve();
      },
      drainResolver: (lease) => {
        calls.push(`queries of ${lease.leaseId}`);

        return Promise.resolve();
      },
    },
    broker: {
      readExecEnv: () => Promise.resolve(answers.env),
      closeGuest: (impID) => {
        calls.push(`connections of ${impID}`);
      },
      endLease: (lease) => {
        calls.push(`end of ${lease.leaseId} at ${lease.outsideIp}`);

        return Promise.resolve();
      },
    },
    dialImp: () => ({ connect: () => Promise.reject(new Error('no dial')) }),
  });

  return {
    db: database.db,
    calls,
    answers,
    findPart: (name: string) => parts.find((part) => part.name === name),
  };
}

test('it refuses a start whose network policy is not in force', async () => {
  const ctx = await setupTest();

  ctx.answers.prepare = buildRefused('POLICY_NOT_IN_FORCE', 'No default route.');

  const part = ctx.findPart('network-policy');

  const answer = await part?.hooks?.beforeStart?.(
    { id: 'imp-1', name: 'ash' },
    new AbortController().signal,
  );

  expect({ answer, codes: part?.hookCodes?.start }).toStrictEqual({
    answer: { kind: 'refused', code: 'POLICY_NOT_IN_FORCE', message: 'No default route.' },
    codes: ['POLICY_NOT_IN_FORCE'],
  });
});

test('it closes the connections of an earlier guest before a start, and lets the start go on', async () => {
  const ctx = await setupTest();

  const answer = await ctx
    .findPart('broker')
    ?.hooks?.beforeStart?.({ id: 'imp-1', name: 'ash' }, new AbortController().signal);

  expect({ answer, calls: ctx.calls }).toStrictEqual({
    answer: null,
    calls: ['connections of imp-1'],
  });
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
    expected: ['rules of slot 4', 'flows of 10.66.0.18 and null', 'queries of lease-9'],
  },
  {
    part: 'network-policy',
    outsideIp6: 'fd00::12',
    expected: ['rules of slot 4', 'flows of 10.66.0.18 and fd00::12', 'queries of lease-9'],
  },
  {
    part: 'broker',
    outsideIp6: null,
    expected: ['end of lease-9 at 10.66.0.18'],
  },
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
