import { expect, test } from 'bun:test';
import { pickReleaseAttachment } from './pick-release-attachment.ts';

test('#pickReleaseAttachment uploads every file to a release that tags the commit and holds none, SHA256SUMS last', () => {
  expect(
    pickReleaseAttachment('abc', 'abc', ['SHA256SUMS', 'impz-linux-x64', 'vmlinux'], []),
  ).toStrictEqual({ isTagged: true, uploads: ['impz-linux-x64', 'vmlinux', 'SHA256SUMS'] });
});

test('#pickReleaseAttachment uploads only the names the release lacks', () => {
  expect(
    pickReleaseAttachment(
      'abc',
      'abc',
      ['SHA256SUMS', 'impz-linux-x64', 'vmlinux'],
      ['impz-linux-x64'],
    ),
  ).toStrictEqual({ isTagged: true, uploads: ['vmlinux', 'SHA256SUMS'] });
});

test('#pickReleaseAttachment uploads nothing to a release that holds every name, and still marks it tagged', () => {
  expect(
    pickReleaseAttachment('abc', 'abc', ['SHA256SUMS', 'vmlinux'], ['vmlinux', 'SHA256SUMS']),
  ).toStrictEqual({ isTagged: true, uploads: [] });
});

test('#pickReleaseAttachment leaves a release that tags another commit alone', () => {
  expect(pickReleaseAttachment('abc', 'def', ['SHA256SUMS', 'vmlinux'], [])).toStrictEqual({
    isTagged: false,
    uploads: [],
  });
});
