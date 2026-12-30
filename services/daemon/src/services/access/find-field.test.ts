import { expect, test } from 'bun:test';
import { findField } from './find-field';

test.each([
  [{ name: 'dev-a' }, 'name', 'dev-a'],
  [{ name: 7 }, 'name', null],
  [{}, 'name', null],
  ['dev-a', 'name', null],
  [null, 'name', null],
])('it reads from %p the field %s as %p', (input, field, value) => {
  expect(findField(input, field)).toBe(value);
});
