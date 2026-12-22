import { expect, test } from 'bun:test';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { collectProtectedImps } from './collect-protected-imps';

test('it names the leased and busy imps, never the one the room was for', () => {
  const attributes = buildMockImpAttributes();
  const base = { attributes, ramMib: 64 };

  expect(
    collectProtectedImps(
      [
        { ...base, id: 'a', name: 'leased', held: true, busy: false },
        { ...base, id: 'b', name: 'idle', held: false, busy: false },
        { ...base, id: 'c', name: 'busy', held: false, busy: true },
        { ...base, id: 'd', name: 'grown', held: false, busy: true },
      ],
      'd',
    ),
  ).toStrictEqual([
    { name: 'leased', attributes, ramMib: 64, leased: true, busy: false },
    { name: 'busy', attributes, ramMib: 64, leased: false, busy: true },
  ]);
});
