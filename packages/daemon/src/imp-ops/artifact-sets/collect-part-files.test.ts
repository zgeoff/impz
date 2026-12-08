import { expect, test } from 'bun:test';
import { collectPartFiles } from './collect-part-files';

test.each([
  { kind: 'image', parts: ['disk'], files: ['disk.ext4'] },
  { kind: 'template', parts: ['disk'], files: ['disk.ext4'] },
  { kind: 'checkpoint', parts: ['disk'], files: ['disk.ext4'] },
  { kind: 'move-disk', parts: ['disk'], files: ['disk.ext4'] },
  { kind: 'sleep', parts: ['vmstate', 'mem'], files: ['vmstate', 'mem'] },
  { kind: 'sleep', parts: ['mem', 'vmstate'], files: ['mem', 'vmstate'] },
  { kind: 'boot-template', parts: ['vmstate', 'mem'], files: ['vmstate', 'mem'] },
] as const)('#collectPartFiles returns the files of a $kind with $parts', (row) => {
  expect(collectPartFiles('art-1', row.kind, row.parts)).toStrictEqual([...row.files]);
});

test.each([
  { kind: 'image', parts: [] },
  { kind: 'image', parts: ['disk', 'disk'] },
  { kind: 'image', parts: ['disk', 'mem'] },
  { kind: 'image', parts: ['config'] },
  { kind: 'checkpoint', parts: ['mem'] },
  { kind: 'move-disk', parts: ['vmstate', 'mem'] },
  { kind: 'sleep', parts: ['disk'] },
  { kind: 'sleep', parts: ['vmstate'] },
  { kind: 'sleep', parts: ['vmstate', 'mem', 'disk'] },
  { kind: 'boot-template', parts: ['mem', 'mem'] },
] as const)('#collectPartFiles refuses a $kind with $parts', (row) => {
  expect(() => collectPartFiles('art-1', row.kind, row.parts)).toThrow(
    `artifact art-1 of kind ${row.kind} names parts`,
  );
});
