import { expect, test } from 'bun:test';
import { isStorageKey } from './is-storage-key';

test.each([
  { key: 'img-one', isKey: true },
  { key: 'new-op1', isKey: true },
  { key: '', isKey: false },
  { key: '..', isKey: false },
  { key: '../victim', isKey: false },
  { key: 'a/b', isKey: false },
  { key: '/etc', isKey: false },
  { key: '-rf', isKey: false },
  { key: 'key with space', isKey: false },
])('#isStorageKey says $key is a key: $isKey', (row) => {
  expect(isStorageKey(row.key)).toBe(row.isKey);
});
