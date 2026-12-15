import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { READ_SCRIPT } from './read-script';

test.each([
  ['utf8', 1, 5, { status: 1, result: '' }],
  ['utf8', 2, 3, { status: 0, result: 'ond\n' }],
  ['base64', 1, 5, { status: 0, result: 'ond\n' }],
] as const)(
  'it reads %s starting at line %i with offset %i',
  async (encoding, line, offset, expected) => {
    const directory = mkdtempSync(join(tmpdir(), 'mcp-page-'));

    onTestFinished(() => {
      rmSync(directory, { recursive: true, force: true });
    });

    const path = join(directory, 'lines');

    writeFileSync(path, 'a\nsecond\nthird\n');

    const process = Bun.spawn(
      ['/bin/sh', '-c', READ_SCRIPT, 'sh', path, String(line), String(offset), '4', encoding],
      { stdout: 'pipe', stderr: 'pipe' },
    );

    const result = await new Response(process.stdout).text();

    const status = await process.exited;

    expect({ status, result }).toStrictEqual(expected);
  },
);
