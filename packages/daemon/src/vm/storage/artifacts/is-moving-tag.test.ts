import { expect, test } from 'bun:test';
import { isMovingTag } from './is-moving-tag';

test.each([
  { name: 'an image name', tag: { scope: 'images' as const, name: 'ubuntu' }, moves: true },
  { name: 'the sleep tag of an imp', tag: { scope: { imp: 'a' }, name: 'sleep' }, moves: true },
  { name: 'a checkpoint label', tag: { scope: { imp: 'a' }, name: 'before' }, moves: false },
  { name: 'a boot tag', tag: { scope: 'boot' as const, name: 'default' }, moves: false },
])('#isMovingTag says $name moves: $moves', (row) => {
  expect(isMovingTag(row.tag)).toBe(row.moves);
});
