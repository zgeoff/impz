import { expect, test } from 'bun:test';
import { formatPinFailure } from './format-pin-failure';

test('it adds the retag hint to a denied pull of a pinned build', () => {
  expect(
    formatPinFailure('pull access denied, repository does not exist', [
      { use: 'FROM', ref: 'imp/retag:1', pin: `imp/retag@sha256:${'a'.repeat(64)}` },
    ]),
  ).toBe(
    `pull access denied, repository does not exist\nimpd pinned FROM imp/retag:1 as imp/retag@sha256:${'a'.repeat(64)}. On the containerd image store a retag of a multi-platform image cannot be pinned: build FROM its original repository, such as busybox:1.37, instead of the retag.`,
  );
});

test('it leaves a failure that is no denied pull as it is', () => {
  expect(
    formatPinFailure('exit code 1', [
      { use: 'FROM', ref: 'imp/retag:1', pin: `imp/retag@sha256:${'a'.repeat(64)}` },
    ]),
  ).toBe('exit code 1');
});

test('it leaves a denied pull of a build with no pins as it is', () => {
  expect(formatPinFailure('pull access denied', [])).toBe('pull access denied');
});
