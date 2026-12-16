import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { isHostLabelChange } from './is-host-label-change';

test.each([
  ['is', 'an update that moved the imp from web', 'web', true],
  ['is not', 'an update that kept its host label', undefined, false],
] as const)(
  'it says %s a host label change for %s',
  (_verdict, _change, fromHostLabel, expected) => {
    expect(
      isHostLabelChange({
        ev: 'ImpChanged',
        imp: buildMockImpRecord(),
        reason: 'updated',
        ...(fromHostLabel !== undefined && { fromHostLabel }),
      }),
    ).toBe(expected);
  },
);

test('it says an added imp is no host label change', () => {
  expect(isHostLabelChange({ ev: 'ImpAdded', imp: buildMockImpRecord() })).toBeFalse();
});
