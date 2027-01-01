import { expect, test } from 'bun:test';
import { readEventsAfter } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { writeUnknownBoot } from '../state/list-cold-boots';
import { openTableCore } from '../tables/open-table-core';
import type { ImpID } from '../tables/types';
import { toCoreEvent } from './to-core-event';

async function setupTest() {
  const database = await createTestDatabase();

  const core = await openTableCore(database.db, {
    columns: {},
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => true, uses: () => ({ exec: 2 }) },
  });

  return { ...database, core };
}

test('it gives the whole imp of an entry, with its cold boots and its open uses', async () => {
  const ctx = await setupTest();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ labels: { crop: 'oats' }, servicePorts: { web: 8080 } }),
  );

  await writeUnknownBoot(ctx.db, imp.id, 'boot-1', new Date(1_800_000_000_000));

  const before = await ctx.db.log.readHead();

  await ctx.core.transact((trx) =>
    ctx.core.appendChange(trx, toTagged<ImpID>(imp.id), 'booted', { durationMs: 40 }),
  );

  const read = await readEventsAfter(ctx.db, { after: before, limit: 1 });
  const [shown] = await ctx.core.readViewImps([imp.id]);

  const row = read.kind === 'events' ? read.events[0] : undefined;

  invariant(row !== undefined && shown !== undefined);

  expect(toCoreEvent(row)).toStrictEqual({
    kind: 'booted',
    body: { durationMs: 40 },
    imp: shown,
    was: null,
  });
});

test('it reports an entry of the core’s that it cannot read, with the ID of its imp', () => {
  const event = toCoreEvent({
    seq: 1,
    at: 1_800_000_000_000,
    kind: 'ImpChanged',
    targetId: 'imp-1',
    operationId: null,
    payload: { ev: 'ImpChanged', reason: 'booted', core: { imp: null, was: null } },
  });

  expect(event).toStrictEqual({
    kind: 'Unreadable',
    body: { impID: 'imp-1' },
    imp: null,
    was: null,
  });
});

test('it gives nothing for an entry with no part of the core’s', () => {
  const event = toCoreEvent({
    seq: 1,
    at: 1_800_000_000_000,
    kind: 'MoveStarted',
    targetId: 'imp-1',
    operationId: null,
    payload: { ev: 'MoveStarted', impId: 'imp-1', name: 'cedar' },
  });

  expect(event).toBeNull();
});
