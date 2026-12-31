import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import { buildMockCoreImp } from './build-mock-core-imp';
import { buildMockDefinition } from './build-mock-definition';

test('it builds an awake imp with the default definition and no claim', () => {
  expect(buildMockCoreImp()).toStrictEqual({
    ...buildMockDefinition(),
    id: toTagged<ImpID>('imp-quarry'),
    state: 'running',
    error: null,
    vmID: 'v_quarry',
    slot: 3,
    claim: null,
    lastActiveAtMs: 1_742_779_638_019,
    lastRequestAtMs: null,
    awakeUntilMs: null,
    createdAtMs: 1_742_779_638_019,
    madeWith: null,
    diskChangedAtMs: null,
    hasHostFaultHold: false,
    hostFaultBootID: null,
    sleptAtMs: null,
    wakes: 0,
    awakeMs: 0,
    isBusy: false,
    uses: {},
  });
});

test('it applies overrides on top of the defaults', () => {
  expect(buildMockCoreImp({ id: 'imp-web', name: 'web', slot: 7 })).toStrictEqual({
    ...buildMockCoreImp(),
    id: toTagged<ImpID>('imp-web'),
    name: 'web',
    slot: 7,
  });
});
