import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { writeStreamFile } from './write-stream-file';

test('it replaces what the path held with every chunk, in order', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impd-stream-file-test-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = join(directory, 'file');

  writeFileSync(path, 'a longer text from an earlier try');

  await writeStreamFile(Readable.from([Buffer.from('one '), Buffer.from('two')]), path);

  expect(readFileSync(path, 'utf8')).toBe('one two');
});
