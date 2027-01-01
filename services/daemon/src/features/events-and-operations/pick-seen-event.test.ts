import { expect, test } from 'bun:test';
import { buildMockCheckpoint } from '@impz/api/test-utils/build-mock-checkpoint';
import { pickSeenEvent } from './pick-seen-event';
import { buildMockLoggedImp } from './test-utils/build-mock-logged-imp';
import type { LoggedImp } from './types';

function setupTest() {
  return {
    place: { seq: 4, at: new Date(1_800_000_000_000) },
    sight: { isImpSeen: (imp: LoggedImp) => imp.project === 'shop', isHostManager: () => false },
  };
}

test('it shows a change of an imp that stays in sight as it was logged', () => {
  const ctx = setupTest();

  const changed = {
    ...ctx.place,
    ev: 'ImpChanged' as const,
    reason: 'updated' as const,
    detail: null,
    was: buildMockLoggedImp({ project: 'shop' }),
    imp: buildMockLoggedImp({ project: 'shop' }),
  };

  expect(pickSeenEvent(changed, ctx.sight)).toStrictEqual(changed);
});

test('it shows an imp that leaves sight as removed, with the imp as it was before', () => {
  const ctx = setupTest();
  const was = buildMockLoggedImp({ project: 'shop' });
  const imp = { ...was, project: 'lab' };

  const seen = pickSeenEvent(
    { ...ctx.place, ev: 'ImpChanged', reason: 'updated', detail: null, was, imp },
    ctx.sight,
  );

  expect(seen).toStrictEqual({ ...ctx.place, ev: 'ImpRemoved', cause: 'out-of-sight', imp: was });
});

test('it shows an imp that comes into sight as appeared', () => {
  const ctx = setupTest();
  const was = buildMockLoggedImp({ project: 'lab' });
  const imp = { ...was, project: 'shop' };

  const seen = pickSeenEvent(
    { ...ctx.place, ev: 'ImpChanged', reason: 'updated', detail: null, was, imp },
    ctx.sight,
  );

  expect(seen).toStrictEqual({ ...ctx.place, ev: 'ImpAdded', reason: 'appeared', imp });
});

test('it judges a change that logged no earlier imp on the imp it has', () => {
  const ctx = setupTest();

  const woke = {
    ...ctx.place,
    ev: 'ImpChanged' as const,
    reason: 'woke' as const,
    detail: null,
    was: null,
    imp: buildMockLoggedImp({ project: 'shop' }),
  };

  expect(pickSeenEvent(woke, ctx.sight)).toStrictEqual(woke);
});

test('it shows a create and a removal of an imp in sight', () => {
  const ctx = setupTest();
  const imp = buildMockLoggedImp({ project: 'shop' });

  expect([
    pickSeenEvent({ ...ctx.place, ev: 'ImpAdded', imp }, ctx.sight),
    pickSeenEvent({ ...ctx.place, ev: 'ImpRemoved', imp }, ctx.sight),
  ]).toStrictEqual([
    { ...ctx.place, ev: 'ImpAdded', reason: 'created', imp },
    { ...ctx.place, ev: 'ImpRemoved', cause: 'removed', imp },
  ]);
});

test('it shows a part’s event of an imp in sight', () => {
  const ctx = setupTest();

  const added = {
    ...ctx.place,
    ev: 'PartEvent' as const,
    body: { ev: 'CheckpointAdded' as const, name: 'dev', checkpoint: buildMockCheckpoint() },
    imp: buildMockLoggedImp({ project: 'shop' }),
  };

  expect(pickSeenEvent(added, ctx.sight)).toStrictEqual(added);
});

test('it shows nothing of an imp out of sight', () => {
  const ctx = setupTest();
  const imp = buildMockLoggedImp({ project: 'lab' });
  const change = { ...ctx.place, ev: 'ImpChanged', detail: null, imp } as const;
  const body = { ev: 'CheckpointAdded', name: 'dev', checkpoint: buildMockCheckpoint() } as const;

  expect([
    pickSeenEvent({ ...ctx.place, ev: 'ImpAdded', imp }, ctx.sight),
    pickSeenEvent({ ...change, reason: 'woke', was: null }, ctx.sight),
    pickSeenEvent({ ...change, reason: 'updated', was: imp }, ctx.sight),
    pickSeenEvent({ ...ctx.place, ev: 'ImpRemoved', imp }, ctx.sight),
    pickSeenEvent(
      { ...ctx.place, ev: 'PartEvent', body, imp },
      { ...ctx.sight, isHostManager: () => true },
    ),
  ]).toStrictEqual([null, null, null, null, null]);
});

test('it shows a part’s event with no imp only to a host manager', () => {
  const ctx = setupTest();

  const added = {
    ...ctx.place,
    ev: 'PartEvent' as const,
    body: { ev: 'CheckpointAdded' as const, name: 'dev', checkpoint: buildMockCheckpoint() },
    imp: null,
  };

  expect([
    pickSeenEvent(added, { isImpSeen: () => true, isHostManager: () => true }),
    pickSeenEvent(added, { isImpSeen: () => true, isHostManager: () => false }),
  ]).toStrictEqual([added, null]);
});
