import { expect, test } from 'bun:test';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { pickImpAtEvent } from './pick-imp-at-event';
import type { ImpRecordEvent } from './read-logged-imps';

function setupTest() {
  const record = buildMockImpRecord({
    id: 'imp-1',
    name: 'web',
    project: 'garden',
    owner: { iss: 'host:a', sub: 'token:one' },
    labels: { team: 'new' },
  });

  return {
    record,
    attributes: { id: 'imp-1', name: 'web', owner: record.owner },
    buildChange: (
      change: Partial<Extract<ImpRecordEvent, { readonly ev: 'ImpChanged' }>>,
      earlier: Partial<ImpRecord>,
    ): ImpRecordEvent => ({
      seq: 9,
      at: new Date(0),
      ev: 'ImpChanged',
      reason: 'updated',
      ...change,
      imp: { ...record, ...earlier },
    }),
  };
}

test('it picks the record now when nothing changed since', () => {
  const ctx = setupTest();
  const imp = pickImpAtEvent(ctx.record, { kind: 'read', change: undefined });

  expect(imp).toStrictEqual({
    isHidden: false,
    attributes: { ...ctx.attributes, project: 'garden', labels: { team: 'new' } },
  });
});

test.each([
  {
    title: 'the project and labels at a wake, which changes neither',
    change: { reason: 'woke' as const },
    earlier: { project: 'shop', labels: { team: 'old' } },
    placed: { project: 'shop', labels: { team: 'old' } },
  },
  {
    title: 'the project in the host label that a move between projects ended',
    change: { fromHostLabel: 'web--shop' },
    earlier: {},
    placed: { project: 'shop', labels: {} },
  },
  {
    title: 'no project when the imp joined its first one',
    change: { fromHostLabel: 'web' },
    earlier: {},
    placed: { project: null, labels: {} },
  },
  {
    title: 'the same project and no labels for an update that moved nothing',
    change: {},
    earlier: {},
    placed: { project: 'garden', labels: {} },
  },
])('it picks $title', (row) => {
  const ctx = setupTest();
  const change = ctx.buildChange(row.change, row.earlier);
  const imp = pickImpAtEvent(ctx.record, { kind: 'read', change });

  expect(imp).toStrictEqual({ isHidden: false, attributes: { ...ctx.attributes, ...row.placed } });
});

test('it picks no imp when the log no longer shows the next change', () => {
  const ctx = setupTest();
  const imp = pickImpAtEvent(ctx.record, { kind: 'unknown' });

  expect(imp).toBeNull();
});

test('it picks no imp when the earlier host label holds another name', () => {
  const ctx = setupTest();
  const change = ctx.buildChange({ fromHostLabel: 'api--shop' }, {});
  const imp = pickImpAtEvent(ctx.record, { kind: 'read', change });

  expect(imp).toBeNull();
});
