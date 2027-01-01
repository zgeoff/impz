import { expect, test } from 'bun:test';
import type { ImpEventLog } from '../core/events/create-imp-event-log';
import type { LoggedImpEvent } from '../core/events/imp-log-entry';
import { buildMockImpRecord } from '../test-utils/core/build-mock-imp-record';
import { createWriteWork } from './create-write-work';
import { followDbWrites } from './follow-db-writes';

function setupTest() {
  const calls: string[] = [];
  const subscribed: { emit: (event: Readonly<LoggedImpEvent>) => void } = { emit: () => {} };

  const log: Pick<ImpEventLog, 'subscribe'> = {
    subscribe: (listen) => {
      subscribed.emit = listen;

      return () => {};
    },
  };

  const writeWork = createWriteWork();

  followDbWrites({
    log,
    writeWork,
    diskUsage: {
      requestRefresh: () => {
        calls.push('disk usage');
      },
    },
    egress: {
      refreshTable: () => {
        calls.push('egress table');

        return Promise.resolve();
      },
    },
    secrets: {
      applyGrants: () => {
        calls.push('grants');

        return Promise.resolve();
      },
    },
  });

  return {
    calls,
    writeWork,
    follow: (event: Readonly<LoggedImpEvent>) => {
      subscribed.emit(event);
    },
  };
}

test('it refreshes the egress table, and leaves the grants alone, for an update that moves an imp', async () => {
  const ctx = setupTest();

  ctx.follow({
    ev: 'ImpChanged',
    imp: buildMockImpRecord({ name: 'web', project: 'shop' }),
    reason: 'updated',
    fromHostLabel: 'web',
    seq: 1,
    at: new Date(0),
  });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual(['egress table']);
});

test('it leaves the grants and egress table alone for an update that keeps the host label', async () => {
  const ctx = setupTest();

  ctx.follow({
    ev: 'ImpChanged',
    imp: buildMockImpRecord(),
    reason: 'updated',
    seq: 1,
    at: new Date(0),
  });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual([]);
});

test('it leaves the egress table alone for a change of an imp that is no update', async () => {
  const ctx = setupTest();

  ctx.follow({
    ev: 'ImpChanged',
    imp: buildMockImpRecord(),
    reason: 'stopped',
    seq: 1,
    at: new Date(0),
  });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual(['disk usage', 'grants']);
});

test('it rebuilds the egress table without a removed imp', async () => {
  const ctx = setupTest();

  ctx.follow({ ev: 'ImpRemoved', imp: buildMockImpRecord(), seq: 1, at: new Date(0) });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual(['disk usage', 'grants', 'egress table']);
});

test('it refreshes the disk usage for an added imp', async () => {
  const ctx = setupTest();

  ctx.follow({ ev: 'ImpAdded', imp: buildMockImpRecord(), seq: 1, at: new Date(0) });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual(['disk usage', 'grants']);
});
