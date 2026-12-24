import { expect, test } from 'bun:test';
import { buildRefused } from './build-refused';
import { isRefused } from './is-refused';

test('it knows a refusal', () => {
  expect(isRefused(buildRefused('NOT_FOUND', 'imp dev not found'))).toBeTrue();
});

test.each([null, 'refused', { kind: 'taken' }, { name: 'dev' }])(
  'it takes %p for an answer',
  (value) => {
    expect(isRefused(value)).toBeFalse();
  },
);
