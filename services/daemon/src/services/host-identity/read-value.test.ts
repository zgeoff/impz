import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readHostIdentity } from '../../impd/create-parts';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-host-id-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  return { dataDir };
}

test('it makes a random 32-hex-digit ID on first use', () => {
  const ctx = setupTest();
  const identity = readHostIdentity(ctx.dataDir);

  expect(identity).toStrictEqual({
    hostID: expect.stringMatching(/^[\da-f]{32}$/v),
    issuer: `host:${identity.hostID}`,
  });
});

test('it keeps a new ID in the data dir, readable by its owner only', () => {
  const ctx = setupTest();
  const id = readHostIdentity(ctx.dataDir).hostID;
  const path = join(ctx.dataDir, 'tailnet-names', 'host-id');

  expect(readFileSync(path, 'utf8')).toBe(`${id}\n`);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('it reads back the same ID on a later call', () => {
  const ctx = setupTest();
  const first = readHostIdentity(ctx.dataDir);

  expect(readHostIdentity(ctx.dataDir)).toStrictEqual(first);
});

test('it reads an ID a restart finds on disk without its surrounding whitespace', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.dataDir, 'tailnet-names'));

  writeFileSync(
    join(ctx.dataDir, 'tailnet-names', 'host-id'),
    '  0123456789abcdef0123456789abcdef\n\n',
  );

  expect(readHostIdentity(ctx.dataDir)).toStrictEqual({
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

  expect(readHostIdentity(ctx.dataDir)).toStrictEqual({
    hostID: 'fedcba9876543210fedcba9876543210',
    issuer: 'host:fedcba9876543210fedcba9876543210',
  });
});

test.each([
  '',
  '0123456789abcdef0123456789abcde',
  'g123456789abcdef0123456789abcdef',
  'FEDCBA9876543210fedcba9876543210',
])('it rejects an invalid ID %j and leaves the file intact', (contents) => {
  const ctx = setupTest();
  const path = join(ctx.dataDir, 'tailnet-names', 'host-id');

  mkdirSync(join(ctx.dataDir, 'tailnet-names'));
  writeFileSync(path, ` ${contents}\n`);

  expect(() => readHostIdentity(ctx.dataDir)).toThrow(path);
  expect(readFileSync(path, 'utf8')).toBe(` ${contents}\n`);
});

test.each([
  { at: 'during the write', file: null },
  { at: 'after publication', file: expect.stringMatching(/^[\da-f]{32}\n$/v) },
])('it leaves a whole ID or none when killed $at on first start', (cut) => {
  const ctx = setupTest();
  const path = join(ctx.dataDir, 'tailnet-names', 'host-id');

  const killed = Bun.spawnSync([
    process.execPath,
    '--eval',
    `
      const [at, dataDir, modulePath] = process.argv.slice(1);
      const fs = require('node:fs');
      const kill = () => process.kill(process.pid, 'SIGKILL');
      if (at === 'during the write') {
        const write = fs.writeSync;
        fs.writeSync = (fd, bytes) => {
          write(fd, bytes.subarray(0, 1));
          kill();
        };
      } else {
        const link = fs.linkSync;
        fs.linkSync = (from, to) => {
          link(from, to);
          kill();
        };
      }
      const { readHostIdentity } = await import(modulePath);
      readHostIdentity(dataDir);
    `,
    '--',
    cut.at,
    ctx.dataDir,
    join(import.meta.dir, '../../impd/create-parts.ts'),
  ]);

  const published = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const restarted = readHostIdentity(ctx.dataDir);

  expect({ signal: killed.signalCode, published, restarted }).toStrictEqual({
    signal: 'SIGKILL',
    published: cut.file,
    restarted:
      published === null
        ? {
            hostID: expect.stringMatching(/^[\da-f]{32}$/v),
            issuer: expect.stringMatching(/^host:[\da-f]{32}$/v),
          }
        : { hostID: published.trim(), issuer: `host:${published.trim()}` },
  });
});
