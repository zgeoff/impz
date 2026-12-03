import { expect, test } from 'bun:test';
import { createTarUsageCounter } from './create-tar-usage-counter';

test('#createTarUsageCounter counts a block and an inode for each entry, hard links included', () => {
  const counter = createTarUsageCounter();

  counter.add('-rw-r--r-- 0/0 10 2026-12-03 20:03 a');
  counter.add('hrw-r--r-- 0/0 0 2026-12-03 20:03 b link to a');

  expect(counter.read()).toStrictEqual({
    bytes: 8192,
    inodes: 2,
    etc: 'missing',
    etcImp: 'missing',
  });
});

test('#createTarUsageCounter reports etc and etc/imp as the last entry of each name left them', () => {
  const counter = createTarUsageCounter();

  counter.add('drwxr-xr-x 0/0 0 2026-12-03 20:03 ./etc/');
  counter.add('lrwxrwxrwx 0/0 0 2026-12-03 20:03 etc/imp -> ../elsewhere');

  expect(counter.read()).toMatchObject({ etc: 'directory', etcImp: 'symlink' });
});
