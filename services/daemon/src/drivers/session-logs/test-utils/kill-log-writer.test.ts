import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { killLogWriter } from './kill-log-writer';

test('it answers the count and the number of writes of a writer that nothing stops', async () => {
  const root = createTempDir('imp-log-writer-');

  const run = await killLogWriter(join(root.path, 'log'), 'abcdefghijklmnopqrstuvwxyz', 0);

  expect(run).toStrictEqual({ signal: null, counted: 26, writes: expect.toBePositive() });
});

test('it kills the writer in the middle of a write', async () => {
  const root = createTempDir('imp-log-writer-');
  const directory = join(root.path, 'log');

  // the folder, the three writes of its first count, and the segment's own file come before it
  const run = await killLogWriter(directory, 'abcdefghijklmnopqrstuvwxyz', 6);

  expect(run).toStrictEqual({ signal: 'SIGKILL', counted: 0, writes: 0 });
  expect(readFileSync(join(directory, '0.seg'), 'utf8')).toBe('ab');
});
