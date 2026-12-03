import { expect, test } from 'bun:test';
import { parseTarListing } from './parse-tar-listing';

test.each([
  {
    title: 'a file takes its size rounded up to whole blocks',
    line: '-rw-r--r-- 0/0 5000 2026-12-03 20:03 usr/bin/tool',
    entry: { bytes: 8192, path: 'usr/bin/tool', kind: 'other' },
  },
  {
    title: 'an empty file takes one block',
    line: '-rw-r--r-- 0/0 0 2026-12-03 20:03 ./etc/empty',
    entry: { bytes: 4096, path: 'etc/empty', kind: 'other' },
  },
  {
    title: 'a hard link takes one block and names its own path, not its target',
    line: 'hrw-r--r-- 1000/1000 0 2026-12-03 20:03 ./f link to ./hl',
    entry: { bytes: 4096, path: 'f', kind: 'other' },
  },
  {
    title: 'a symlink names its own path, not its target',
    line: 'lrwxrwxrwx 0/0 0 2026-12-03 20:03 ./etc -> usr/etc',
    entry: { bytes: 4096, path: 'etc', kind: 'symlink' },
  },
  {
    title: 'a directory drops its trailing slash',
    line: 'drwxr-xr-x 0/0 0 2026-12-03 20:03 ./etc/imp/',
    entry: { bytes: 4096, path: 'etc/imp', kind: 'directory' },
  },
  {
    title: 'a long name, which tar lists as one line, keeps its whole path',
    line: `-rw-r--r-- 1000/1000 2 2026-12-03 20:03 ./${'d'.repeat(130)}/file`,
    entry: { bytes: 4096, path: `${'d'.repeat(130)}/file`, kind: 'other' },
  },
  {
    title: 'a sparse file takes its full length',
    line: '-rw-r--r-- 1000/1000 3145730 2026-12-03 20:03 ./sp',
    entry: { bytes: 3_149_824, path: 'sp', kind: 'other' },
  },
  {
    title: 'a PAX entry with a name of spaces keeps them',
    line: '-rw-r--r-- 1000/1000 10 2026-12-03 20:03 ./sp ace/file name',
    entry: { bytes: 4096, path: 'sp ace/file name', kind: 'other' },
  },
  {
    title: 'a device node, which lists major and minor in place of a size, takes one block',
    line: 'crw-rw-rw- 0/0 1,3 2026-12-03 20:03 dev/null',
    entry: { bytes: 4096, path: 'dev/null', kind: 'other' },
  },
  {
    title: 'a line it cannot read takes one block with no path',
    line: 'tar: something odd',
    entry: { bytes: 4096, path: null, kind: 'other' },
  },
])('#parseTarListing reads $title', (row) => {
  expect(parseTarListing(row.line)).toStrictEqual(row.entry);
});
