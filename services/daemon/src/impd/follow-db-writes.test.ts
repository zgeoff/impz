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
        closeImp: (impId) => {
          calls.push(`close ${impId}`);

          return Promise.resolve();
        },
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

test('it closes the imp’s listeners, then resyncs the listeners, tailnet names and egress table, and leaves the grants alone, for an update that moves an imp', async () => {
  const ctx = setupTest();
  const web = buildMockImpRecord({ name: 'web', project: 'shop' });

  ctx.follow({
    ev: 'ImpChanged',
    imp: web,
    reason: 'updated',
    fromHostLabel: 'web',
    seq: 1,
    at: new Date(0),
  });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual([`close ${web.id}`, 'listeners', 'names', 'egress table']);
});

test('it closes the imp’s listeners for each of two updates that move an imp out of its project and back', async () => {
  const ctx = setupTest();
  const web = buildMockImpRecord({ name: 'web' });

  ctx.follow({
    ev: 'ImpChanged',
    imp: { ...web, project: 'shop' },
    reason: 'updated',
    fromHostLabel: 'web',
    seq: 1,
    at: new Date(0),
  });

  ctx.follow({
    ev: 'ImpChanged',
    imp: web,
    reason: 'updated',
    fromHostLabel: 'web--shop',
    seq: 2,
    at: new Date(0),
  });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls.filter((call) => call.startsWith('close '))).toStrictEqual([
    `close ${web.id}`,
    `close ${web.id}`,
  ]);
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

  expect(ctx.calls).toStrictEqual(['disk usage', 'listeners', 'grants', 'names']);
});

test('it rebuilds the egress table without a removed imp', async () => {
  const ctx = setupTest();

  ctx.follow({ ev: 'ImpRemoved', imp: buildMockImpRecord(), seq: 1, at: new Date(0) });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual(['disk usage', 'listeners', 'grants', 'names', 'egress table']);
});

test('it refreshes the disk usage for an added imp', async () => {
  const ctx = setupTest();

  ctx.follow({ ev: 'ImpAdded', imp: buildMockImpRecord(), seq: 1, at: new Date(0) });

  await ctx.writeWork.stop(1000);

  expect(ctx.calls).toStrictEqual(['disk usage', 'listeners', 'grants', 'names']);
});
