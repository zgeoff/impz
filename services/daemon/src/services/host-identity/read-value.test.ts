import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readValue } from './read-value';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-host-id-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  return { dataDir };
}

test('it makes a random 32-hex-digit ID on first use', () => {
  const ctx = setupTest();

  expect(readValue(ctx.dataDir).hostID).toMatch(/^[\da-f]{32}$/v);
});

test('it keeps a new ID in the data dir, readable by its owner only', () => {
  const ctx = setupTest();
  const id = readValue(ctx.dataDir).hostID;
  const path = join(ctx.dataDir, 'tailnet-names', 'host-id');

  expect(readFileSync(path, 'utf8')).toBe(`${id}\n`);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('it reads back the same ID on a later call', () => {
  const ctx = setupTest();
  const first = readValue(ctx.dataDir);

  expect(readValue(ctx.dataDir)).toStrictEqual(first);
});

test('it reads an ID a restart finds on disk without its surrounding whitespace', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.dataDir, 'tailnet-names'));

  writeFileSync(
    join(ctx.dataDir, 'tailnet-names', 'host-id'),
    '  0123456789abcdef0123456789abcdef\n\n',
  );

  expect(readValue(ctx.dataDir)).toStrictEqual({
    hostID: '0123456789abcdef0123456789abcdef',
    issuer: 'host:0123456789abcdef0123456789abcdef',
  });
});

test('it returns an ID already in the data dir unchanged', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.dataDir, 'tailnet-names'));

  writeFileSync(
    join(ctx.dataDir, 'tailnet-names', 'host-id'),
    'fedcba9876543210fedcba9876543210\n',
  );

  expect(readValue(ctx.dataDir)).toStrictEqual({
    hostID: 'fedcba9876543210fedcba9876543210',
    issuer: 'host:fedcba9876543210fedcba9876543210',
  });
});

test('it keeps a malformed ID on disk and uses its trimmed contents', () => {
  const ctx = setupTest();
  const path = join(ctx.dataDir, 'tailnet-names', 'host-id');

  mkdirSync(join(ctx.dataDir, 'tailnet-names'));
  writeFileSync(path, ' slate\n');

  expect(readValue(ctx.dataDir)).toStrictEqual({ hostID: 'slate', issuer: 'host:slate' });
  expect(readFileSync(path, 'utf8')).toBe(' slate\n');
});
