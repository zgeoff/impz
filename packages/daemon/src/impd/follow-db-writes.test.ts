import { expect, test } from 'bun:test';
import type { ImpEventLog } from '../platform/db/create-imp-event-log';
import type { LoggedImpEvent } from '../platform/db/imp-log-entry';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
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
    proxyHolder: {
      proxy: {
        syncListeners: () => {
          calls.push('listeners');

          return Promise.resolve();
        },
      },
    },
    namesHolder: {
      names: {
        trySync: () => {
          calls.push('names');

          return Promise.resolve();
        },
      },
    },
    egress: {
      refreshTable: () => {
        calls.push('egress table');

        return Promise.resolve();
      },
    },
    broker: {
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

test('it resyncs the listeners, grants, tailnet names and egress table for an update that moves an imp', async () => {
  const ctx = setupTest();

  ctx.follow({
    ev: 'ImpChanged',
    imp: buildMockImpRecord({ name: 'web', project: 'shop' }),
    reason: 'updated',
    fromHostLabel: 'web',
    seq: 1,
    at: new Date(0),
  });

  await ctx.writeWork.stop();

  expect(ctx.calls).toStrictEqual(['listeners', 'grants', 'names', 'egress table']);
});

test('it leaves the listeners, names, grants and egress table alone for an update that keeps the host label', async () => {
  const ctx = setupTest();

  ctx.follow({
    ev: 'ImpChanged',
    imp: buildMockImpRecord(),
    reason: 'updated',
    seq: 1,
    at: new Date(0),
  });

  await ctx.writeWork.stop();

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

  await ctx.writeWork.stop();

  expect(ctx.calls).toStrictEqual(['disk usage', 'listeners', 'grants', 'names']);
});

test('it refreshes the disk usage for an added imp', async () => {
  const ctx = setupTest();

  ctx.follow({ ev: 'ImpAdded', imp: buildMockImpRecord(), seq: 1, at: new Date(0) });

  await ctx.writeWork.stop();

  expect(ctx.calls).toStrictEqual(['disk usage', 'listeners', 'grants', 'names']);
});
