import { expect, test } from 'bun:test';
import { parseStoredTag } from './parse-stored-tag';
import { toStoredTag } from './to-stored-tag';

test.each([
  { scope: 'boot' as const, stored: 'boot' },
  { scope: { imp: 'imp-1' }, stored: 'imp:imp-1' },
])('#parseStoredTag reads back the scope $stored that #toStoredTag wrote', (row) => {
  const tag = { scope: row.scope, name: 'label' };

  expect([toStoredTag(tag), parseStoredTag(toStoredTag(tag))]).toStrictEqual([
    { scope: row.stored, name: 'label' },
    tag,
  ]);
});

test('#parseStoredTag refuses the scope of an image name, which the images service writes', () => {
  expect(() => parseStoredTag({ scope: 'images', name: 'ubuntu' })).toThrow();
});
