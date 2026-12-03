import { expect, test } from 'bun:test';
import { pickCLIAttachment } from './pick-cli-attachment.ts';

test('#pickCLIAttachment uploads to a release that tags the commit and lacks SHA256SUMS', () => {
  expect(pickCLIAttachment('abc', 'abc', ['impz-linux-x64'])).toStrictEqual({
    isTagged: true,
    shouldUpload: true,
  });
});

test('#pickCLIAttachment uploads to a release with no asset at all', () => {
  expect(pickCLIAttachment('abc', 'abc', [])).toStrictEqual({ isTagged: true, shouldUpload: true });
});

test('#pickCLIAttachment keeps the release that has SHA256SUMS, and still marks it tagged', () => {
  expect(pickCLIAttachment('abc', 'abc', ['impz-linux-x64', 'SHA256SUMS'])).toStrictEqual({
    isTagged: true,
    shouldUpload: false,
  });
});

test('#pickCLIAttachment leaves a release that tags another commit alone', () => {
  expect(pickCLIAttachment('abc', 'def', [])).toStrictEqual({
    isTagged: false,
    shouldUpload: false,
  });
});
