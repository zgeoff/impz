import { expect, test } from 'bun:test';
import { parseTarListing } from './parse-tar-listing';

test.each([
  {
    title: 'a file takes its size rounded up to whole blocks',
    line: 'block 3: -rw-r--r-- 0/0 5000 2026-12-03 20:03 "usr/bin/tool"',
    listing: {
      kind: 'entry',
      entry: {
        block: 3,
        bytes: 8192,
        dataBytes: 5000,
        path: 'usr/bin/tool',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'an empty file takes one block',
    line: 'block 0: -rw-r--r-- 0/0 0 2026-12-03 20:03 "./etc/empty"',
    listing: {
      kind: 'entry',
      entry: {
        block: 0,
        bytes: 4096,
        dataBytes: 0,
        path: 'etc/empty',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a hard link takes one block and names its own path and its target',
    line: 'block 7: hrw-r--r-- 1000/1001 0 2026-12-03 20:03 "./f" link to "./hl"',
    listing: {
      kind: 'entry',
      entry: {
        block: 7,
        bytes: 4096,
        dataBytes: 0,
        path: 'f',
        kind: 'other',
        linkTarget: 'hl',
        owner: { mode: 0o10_0644, uid: 1000, gid: 1001 },
      },
    },
  },
  {
    title: 'a symlink names its own path, not its target',
    line: 'block 1: lrwxrwxrwx 0/0 0 2026-12-03 20:03 "./etc" -> "usr/etc"',
    listing: {
      kind: 'entry',
      entry: {
        block: 1,
        bytes: 4096,
        dataBytes: 0,
        path: 'etc',
        kind: 'symlink',
        linkTarget: null,
        owner: { mode: 0o12_0777, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a symlink target one byte short of the overflow length',
    line: `block 1: lrwxrwxrwx 0/0 0 2026-12-03 20:03 "./far" -> "${'a'.repeat(1023)}"`,
    listing: {
      kind: 'entry',
      entry: {
        block: 1,
        bytes: 4096,
        dataBytes: 0,
        path: 'far',
        kind: 'symlink',
        linkTarget: null,
        owner: { mode: 0o12_0777, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a directory drops its trailing slash and keeps its sticky bit',
    line: 'block 2: drwxrwxrwt 0/0 0 2026-12-03 20:03 "./etc/imp/"',
    listing: {
      kind: 'entry',
      entry: {
        block: 2,
        bytes: 4096,
        dataBytes: 0,
        path: 'etc/imp',
        kind: 'directory',
        linkTarget: null,
        owner: { mode: 0o04_1777, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a setuid file keeps its bit and its execute bit',
    line: 'block 2: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 "bin/tool"',
    listing: {
      kind: 'entry',
      entry: {
        block: 2,
        bytes: 4096,
        dataBytes: 5,
        path: 'bin/tool',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_4750, uid: 1000, gid: 1001 },
      },
    },
  },
  {
    title: 'a file with the special bits and no execute bits keeps the bits',
    line: 'block 2: -rwSr--r-T 0/0 5 2026-12-03 20:03 "bin/odd"',
    listing: {
      kind: 'entry',
      entry: {
        block: 2,
        bytes: 4096,
        dataBytes: 5,
        path: 'bin/odd',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_5644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a sparse file takes its full length',
    line: 'block 4: -rw-r--r-- 1000/1000 3145730 2026-12-03 20:03 "./sp"',
    listing: {
      kind: 'entry',
      entry: {
        block: 4,
        bytes: 3_149_824,
        dataBytes: 3_145_730,
        path: 'sp',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 1000, gid: 1000 },
      },
    },
  },
  {
    title: 'an entry dated after year 9999 takes its full length',
    line: 'block 9: -rw-r--r-- 0/0 8192 10000-01-01 00:00 "pax-header-entry"',
    listing: {
      kind: 'entry',
      entry: {
        block: 9,
        bytes: 8192,
        dataBytes: 8192,
        path: 'pax-header-entry',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a name of spaces keeps them',
    line: 'block 5: -rw-r--r-- 1000/1000 10 2026-12-03 20:03 "./sp ace/file name"',
    listing: {
      kind: 'entry',
      entry: {
        block: 5,
        bytes: 4096,
        dataBytes: 10,
        path: 'sp ace/file name',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 1000, gid: 1000 },
      },
    },
  },
  {
    title: 'a device node, which lists major and minor in place of a size, takes one block',
    line: 'block 6: crw-rw-rw- 0/0 1,3 2026-12-03 20:03 "dev/null"',
    listing: {
      kind: 'entry',
      entry: {
        block: 6,
        bytes: 4096,
        dataBytes: 0,
        path: 'dev/null',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o02_0666, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a path with a leading slash as the same path without it',
    line: 'block 2: drwx------ 0/0 0 2026-12-03 20:03 "/etc/"',
    listing: {
      kind: 'entry',
      entry: {
        block: 2,
        bytes: 4096,
        dataBytes: 0,
        path: 'etc',
        kind: 'directory',
        linkTarget: null,
        owner: { mode: 0o04_0700, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'the octal and letter escapes of a name as its bytes',
    line: String.raw`block 2: -rw-r--r-- 0/0 1 2026-12-03 20:03 "caf\303\251/a\nb"`,
    listing: {
      kind: 'entry',
      entry: {
        block: 2,
        bytes: 4096,
        dataBytes: 1,
        path: 'cafÃ©/a\nb',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a hard link whose own name holds the words that join a name to its target',
    line: 'block 7: hrw-r--r-- 0/0 0 2026-12-03 20:03 "alias link to real" link to "real"',
    listing: {
      kind: 'entry',
      entry: {
        block: 7,
        bytes: 4096,
        dataBytes: 0,
        path: 'alias link to real',
        kind: 'other',
        linkTarget: 'real',
        owner: { mode: 0o10_0644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title:
      'a symlink whose own name holds an arrow and whose target is one byte short of the overflow length',
    line: `block 1: lrwxrwxrwx 0/0 0 2026-12-03 20:03 "a -> b" -> "${'a'.repeat(1023)}"`,
    listing: {
      kind: 'entry',
      entry: {
        block: 1,
        bytes: 4096,
        dataBytes: 0,
        path: 'a -> b',
        kind: 'symlink',
        linkTarget: null,
        owner: { mode: 0o12_0777, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'a name with an escaped quote',
    line: String.raw`block 2: -rw-r--r-- 0/0 1 2026-12-03 20:03 "say \"hi\""`,
    listing: {
      kind: 'entry',
      entry: {
        block: 2,
        bytes: 4096,
        dataBytes: 1,
        path: 'say "hi"',
        kind: 'other',
        linkTarget: null,
        owner: { mode: 0o10_0644, uid: 0, gid: 0 },
      },
    },
  },
  {
    title: 'the end of the archive',
    line: 'block 15: ** Block of NULs **',
    listing: { kind: 'end', block: 15 },
  },
])('#parseTarListing reads $title', (row) => {
  expect(parseTarListing(row.line)).toStrictEqual(row.listing);
});

test.each([
  {
    title: 'a line that is neither an entry nor the end of the archive',
    line: 'tar: something odd',
  },
  {
    title: 'an entry with a name that climbs out of the image',
    line: 'block 2: -rw-r--r-- 0/0 1 2026-12-03 20:03 "etc/../../outside"',
  },
  {
    title: 'a name that is not in quotes',
    line: 'block 2: -rw-r--r-- 0/0 1 2026-12-03 20:03 plain',
  },
  {
    title: 'a hard link that tar prints with the arrow of a symlink',
    line: 'block 2: hrw-r--r-- 0/0 0 2026-12-03 20:03 "a" -> "b"',
  },
  {
    title: 'a symlink whose target is 1024 bytes long',
    line: `block 2: lrwxrwxrwx 0/0 0 2026-12-03 20:03 "link" -> "${'a'.repeat(1024)}"`,
  },
  {
    title: 'a symlink whose target is 2048 bytes long',
    line: `block 2: lrwxrwxrwx 0/0 0 2026-12-03 20:03 "odd" -> "${'a'.repeat(2048)}"`,
  },
])('#parseTarListing refuses $title', (row) => {
  expect(parseTarListing(row.line)).toMatchObject({ kind: 'refused', code: 'BAD_REQUEST' });
});
