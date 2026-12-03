import { expect, test } from 'bun:test';
import { pickCLIAttachment } from './pick-cli-attachment.ts';

test('#pickCLIAttachment uploads to a release that tags the commit and lacks SHA256SUMS', () => {
  expect(pickCLIAttachment('abc', 'abc', ['impz-linux-x64'])).toStrictEqual({
    isTagged: true,
    shouldUpload: true,
    isStranded: false,
  });
});

test('#pickCLIAttachment uploads to a release with no asset at all', () => {
  expect(pickCLIAttachment('abc', 'abc', [])).toStrictEqual({
    isTagged: true,
    shouldUpload: true,
    isStranded: false,
  });
});

test('#pickCLIAttachment keeps the release that has SHA256SUMS, and still marks it tagged', () => {
  expect(pickCLIAttachment('abc', 'abc', ['impz-linux-x64', 'SHA256SUMS'])).toStrictEqual({
    isTagged: true,
    shouldUpload: false,
    isStranded: false,
  });
});

test('#pickCLIAttachment leaves a release that tags another commit alone', () => {
  expect(pickCLIAttachment('abc', 'def', [])).toStrictEqual({
    isTagged: false,
    shouldUpload: false,
    isStranded: false,
  });
});

test('#pickCLIAttachment reports a release that tags another commit and holds binaries without SHA256SUMS as stranded', () => {
  expect(pickCLIAttachment('tagged-commit', 'later-commit', ['impz-linux-x64'])).toStrictEqual({
    isTagged: false,
    shouldUpload: false,
    isStranded: true,
  });
});

test('#pickCLIAttachment does not report a release that tags another commit and has SHA256SUMS as stranded', () => {
  expect(
    pickCLIAttachment('tagged-commit', 'later-commit', ['impz-linux-x64', 'SHA256SUMS']),
  ).toStrictEqual({ isTagged: false, shouldUpload: false, isStranded: false });
});
