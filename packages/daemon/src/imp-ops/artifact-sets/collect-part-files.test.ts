import { expect, test } from 'bun:test';
import { collectPartFiles } from './collect-part-files';

test('#collectPartFiles returns the file of a disk part', () => {
  expect(collectPartFiles('img-1', ['disk'])).toStrictEqual(['disk.ext4']);
});

test.each([
  ['no part', [], 'artifact img-1 names no disk part'],
  ['a part twice', ['disk', 'disk'], 'artifact img-1 names a part twice'],
  ['a part that this host does not store', ['disk', 'mem'], 'this host stores no mem part yet'],
] as const)('#collectPartFiles refuses %s', (_name, parts, message) => {
  expect(() => collectPartFiles('img-1', parts)).toThrow(message);
});
