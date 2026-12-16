import { expect, test } from 'bun:test';
import { ImpRefSchema } from './imp-ref-schema';
import { isImpRef } from './is-imp-ref';
import { parseImpRef } from './parse-imp-ref';
import type { ImpRef } from './parse-imp-ref';

test.each<[string, ImpRef | null]>([
  [
    '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    { kind: 'id', id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' },
  ],
  ['web', { kind: 'name', project: null, name: 'web' }],
  ['a', { kind: 'name', project: null, name: 'a' }],
  ['a--b', { kind: 'name', project: null, name: 'a--b' }],
  ['shop/pr-142', { kind: 'name', project: 'shop', name: 'pr-142' }],
  ['shop/ab', null],
  ['shop/a--b', null],
  ['sh/web', null],
  ['-shop/web', null],
  ['shop-/web', null],
  ['sh--op/web', null],
  ['Shop/web', null],
  ['shop/web/extra', null],
  ['/web', null],
  ['shop/', null],
  ['', null],
  ['Web', null],
  ['1web', null],
])('#parseImpRef reads %p as %p', (text, ref) => {
  expect(parseImpRef(text)).toStrictEqual(ref);
});

test.each([
  ['0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', true],
  ['shop/pr-142', true],
  ['web', true],
  ['shop/a--b', false],
  ['', false],
])('#isImpRef answers %p with %p', (text, answer) => {
  expect(isImpRef(text)).toBe(answer);
});

test.each([
  ['shop/pr-142', true],
  ['no spaces', false],
])('#ImpRefSchema parses %p with success %p', (text, success) => {
  expect(ImpRefSchema.safeParse(text).success).toBe(success);
});
