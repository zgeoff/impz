import { expect, test } from 'bun:test';
import { toKeptCopyPath } from './read-kept-copy-path';

test('#toKeptCopyPath names the disk of the copy that the last backup kept', () => {
  expect(toKeptCopyPath('imp-1', 'f-0193')).toBe('/var/lib/imp/artifacts/f-0193/disk.ext4');
});

test('#toKeptCopyPath throws when no copy was kept', () => {
  expect(() => toKeptCopyPath('imp-1', '')).toThrow('kept no copy of imp-1');
});
