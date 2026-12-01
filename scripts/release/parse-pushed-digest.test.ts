import { expect, test } from 'bun:test';
import { parsePushedDigest } from './parse-pushed-digest';

test('#parsePushedDigest reads the digest from the last line of a push', () => {
  const output = [
    'The push refers to repository [ghcr.io/zgeoff/imp-host]',
    '5f70bf18a086: Layer already exists',
    `2.0.1: digest: sha256:${'0123456789abcdef'.repeat(4)} size: 1573`,
    '',
  ].join('\n');

  expect(parsePushedDigest(output)).toBe(`sha256:${'0123456789abcdef'.repeat(4)}`);
});

test.each([
  ['no digest line', 'The push refers to repository [ghcr.io/zgeoff/imp-host]\n'],
  ['a digest that is not sha256', `2.0.1: digest: md5:${'a'.repeat(32)} size: 1573\n`],
  ['a short digest', 'digest: sha256:0123 size: 1573\n'],
])('#parsePushedDigest finds none in %s', (_label, output) => {
  expect(parsePushedDigest(output)).toBeNull();
});
