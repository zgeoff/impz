import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import type { ImpID } from '../tables/types';
import { toCoreFact } from './to-core-fact';

test('it names a new imp created, with the imp as it is now', () => {
  const imp = buildMockImpRecord({ id: 'imp-1' });
  const fact = toCoreFact({ ev: 'ImpAdded', imp });

  expect(fact).toStrictEqual({
    event: { kind: 'created', impID: toTagged<ImpID>('imp-1'), body: {} },
    imp,
    was: null,
  });
});

test('it names an imp that is gone removed, with the imp as it was', () => {
  const imp = buildMockImpRecord({ id: 'imp-1' });
  const fact = toCoreFact({ ev: 'ImpRemoved', imp });

  expect(fact).toStrictEqual({
    event: { kind: 'removed', impID: toTagged<ImpID>('imp-1'), body: {} },
    imp: null,
    was: imp,
  });
});

test('it names a change by its reason, with the detail as the body', () => {
  const was = buildMockImpRecord({ id: 'imp-1', state: 'sleeping' });
  const imp = { ...was, state: 'running' as const };

  const fact = toCoreFact({
    ev: 'ImpChanged',
    imp,
    was,
    reason: 'woke',
    detail: { durationMs: 40, trigger: undefined },
  });

  expect(fact).toStrictEqual({
    event: { kind: 'woke', impID: toTagged<ImpID>('imp-1'), body: { durationMs: 40 } },
    imp,
    was,
  });
});

test('it gives a change without a detail an empty body', () => {
  const imp = buildMockImpRecord({ id: 'imp-1' });
  const fact = toCoreFact({ ev: 'ImpChanged', imp, reason: 'stopped' });

  expect(fact).toStrictEqual({
    event: { kind: 'stopped', impID: toTagged<ImpID>('imp-1'), body: {} },
    imp,
    was: null,
  });
});

test('it hands on a decision about host memory without its imp in the body', () => {
  const imp = buildMockImpRecord({ id: 'imp-1' });

  const fact = toCoreFact({
    ev: 'GovernorDecision',
    decision: 'admitted',
    impId: 'imp-1',
    imp,
    name: 'cedar',
    trigger: 'admission',
    usedMib: 512,
    budgetMib: 4096,
  });

  expect(fact).toStrictEqual({
    event: {
      kind: 'GovernorDecision',
      impID: toTagged<ImpID>('imp-1'),
      body: {
        decision: 'admitted',
        name: 'cedar',
        trigger: 'admission',
        usedMib: 512,
        budgetMib: 4096,
      },
    },
    imp,
    was: null,
  });
});

test('it gives nothing for an entry that a feature writes', () => {
  const fact = toCoreFact({ ev: 'MoveStarted', impId: 'imp-1', name: 'cedar' });

  expect(fact).toBeNull();
});
