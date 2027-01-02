import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/core/build-mock-imp-record';
import { toStoredImp } from '../write-imp/to-stored-imp';
import { toEventImps } from './to-event-imps';

test('it gives the imp of a change, and the imp before it', () => {
  const imp = buildMockImpRecord({ project: 'shop' });
  const was = buildMockImpRecord({ project: 'lab' });

  expect(
    toEventImps({ seq: 4, at: new Date(0), ev: 'ImpChanged', reason: 'updated', imp, was }),
  ).toStrictEqual({ imp: toStoredImp(imp), was: toStoredImp(was) });
});

test('it gives null for each imp that the event did not log', () => {
  expect(
    toEventImps({ seq: 4, at: new Date(0), ev: 'MoveStarted', impId: 'imp-heron', name: 'heron' }),
  ).toStrictEqual({ imp: null, was: null });
});
