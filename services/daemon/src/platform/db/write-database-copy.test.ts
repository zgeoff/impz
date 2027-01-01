import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatRunPrefix } from '@impz/testing/stand-in/platform/format-run-prefix';
import { readRunOwner } from '@impz/testing/stand-in/platform/read-run-owner';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createDiskBudget } from '../../core/files/disk-budget';
import { writeApiCall } from '../../services/access/storage/list-api-calls';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockNewApiCall } from '../../test-utils/platform/build-mock-new-api-call';
import { createMigratedDatabaseFile } from '../../test-utils/platform/create-migrated-database-file';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { seedOAuthUser } from '../../test-utils/platform/seed-oauth-user';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { openDatabase } from './open-database';
import { writeMoveTicket } from './read-move-ticket';
import { readNames } from './read-names';
import { MIGRATIONS } from './run-migrations';
import {
  removePartialDatabaseCopies,
  writeConsistentCopy,
  writeDatabaseCopy,
} from './write-database-copy';

// impd keeps its database in WAL mode, so a copy taken while writes run must
// read past the log
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const prefix = formatRunPrefix(readRunOwner());
  const dataDir = mkdtempSync(join(tmpdir(), `${prefix}impd-db-copy-`));

  stack.defer(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const lastMigration = Object.keys(MIGRATIONS).toSorted().at(-1);

  invariant(lastMigration !== undefined);

  await createMigratedDatabaseFile(join(dataDir, 'imp.sqlite'), lastMigration);

  const db = await openDatabase(join(dataDir, 'imp.sqlite'), Date.now);

  stack.defer(() => db.destroy());

  return { dataDir, db };
}

test('#writeDatabaseCopy returns the copy’s path, size, schema version and integrity', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const copy = await writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'nightly',
    now: () => 1_800_000_000_000,
  });

  const digest = createHash('sha256').update(readFileSync(copy.path)).digest('hex');

  expect(readdirSync(join(ctx.dataDir, 'db/receipts'))).toStrictEqual([digest]);

  const lastMigration = Object.keys(MIGRATIONS).toSorted().at(-1);
  const written = statSync(join(ctx.dataDir, 'db-copies', 'nightly.sqlite'));

  invariant(lastMigration !== undefined);

  expect(copy).toStrictEqual({
    path: join(ctx.dataDir, 'db-copies', 'nightly.sqlite'),
    sizeBytes: written.size,
    lastMigration,
    integrity: 'ok',
    createdAt: new Date(1_800_000_000_000),
  });
});

test('#writeDatabaseCopy makes the copy readable by its owner only', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  await writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'nightly',
    now: Date.now,
  });

  expect(statSync(join(ctx.dataDir, 'db-copies', 'nightly.sqlite')).mode & 0o777).toBe(0o600);
});

test('#writeDatabaseCopy makes an existing copies directory owner-only', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.dataDir, 'db-copies'), { mode: 0o755 });

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  await writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'mode',
    now: Date.now,
  });

  expect(statSync(join(ctx.dataDir, 'db-copies')).mode & 0o777).toBe(0o700);
});

test('#writeDatabaseCopy takes a whole copy while writes run', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const writes = Array.from({ length: 200 }, (_, index) =>
    writeApiCall(ctx.db, buildMockNewApiCall({ at: new Date(index), procedure: 'test.write' })),
  );

  const [copy] = await Promise.all([
    writeDatabaseCopy(ctx.db, {
      diskBudget: budget,
      dataDir: ctx.dataDir,
      name: 'busy',
      now: Date.now,
    }),
    ...writes,
  ]);

  const opened = new Database(copy.path, { readonly: true });

  onTestFinished(() => {
    opened.close();
  });

  expect(opened.query('PRAGMA integrity_check').all()).toStrictEqual([{ integrity_check: 'ok' }]);
});

test('#writeDatabaseCopy holds a prefix of the writes that run meanwhile', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const writes = Array.from({ length: 200 }, (_, index) =>
    writeApiCall(ctx.db, buildMockNewApiCall({ at: new Date(index), procedure: 'test.write' })),
  );

  const [copy] = await Promise.all([
    writeDatabaseCopy(ctx.db, {
      diskBudget: budget,
      dataDir: ctx.dataDir,
      name: 'busy',
      now: Date.now,
    }),
    ...writes,
  ]);

  const opened = new Database(copy.path, { readonly: true });

  onTestFinished(() => {
    opened.close();
  });

  const ats = z
    .array(z.object({ at: z.number() }))
    .parse(opened.query('SELECT at FROM api_audit ORDER BY at').all())
    .map((row) => row.at);

  expect(ats).toStrictEqual(Array.from({ length: ats.length }, (_, index) => index));
});

test('#writeDatabaseCopy refuses a copy past the disk reserve, and leaves no file', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const refused = writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'full',
    now: Date.now,
  });

  await expect(refused).rejects.toMatchObject({ code: 'DISK_FULL' });

  expect(readdirSync(join(ctx.dataDir, 'db-copies'))).toStrictEqual([]);
});

test('#writeDatabaseCopy refuses a name a copy already has, and keeps that copy', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  mkdirSync(join(ctx.dataDir, 'db-copies'));
  writeFileSync(join(ctx.dataDir, 'db-copies', 'nightly.sqlite'), 'an earlier copy');

  const refused = writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'nightly',
    now: Date.now,
  });

  await expect(refused).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'database-copy', name: 'nightly' },
  });

  const kept = await Bun.file(join(ctx.dataDir, 'db-copies', 'nightly.sqlite')).text();

  expect(kept).toBe('an earlier copy');
});

test('#writeDatabaseCopy removes the half-written copy of a copy that fails', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  // VACUUM INTO cannot run inside a transaction, so the copy step fails
  const failed = ctx.db.transaction().execute((trx) =>
    writeDatabaseCopy(trx, {
      diskBudget: budget,
      dataDir: ctx.dataDir,
      name: 'nightly',
      now: Date.now,
    }),
  );

  await expect(failed).rejects.toThrowWithMessage(
    Error,
    /cannot VACUUM from within a transaction/u,
  );

  expect(readdirSync(join(ctx.dataDir, 'db-copies'))).toStrictEqual([]);
});

test('#writeDatabaseCopy keeps the secret of a set ticket out of the copy, and out of the live database it was taken from', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const secret = 'move-ticket-secret-for-a-copy-test';

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ kind: 'set', set_secret: secret }));

  const copy = await writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'nightly',
    now: Date.now,
  });

  const opened = new Database(copy.path, { readonly: true });

  onTestFinished(() => {
    opened.close();
  });

  const inCopy = opened.query('SELECT set_secret FROM move_tickets').all();

  const live = await ctx.db.selectFrom('move_tickets').select('set_secret').execute();
  const bytes = await Bun.file(copy.path).arrayBuffer();

  expect({
    inCopy,
    onDisk: Buffer.from(bytes).includes(secret),
    live,
  }).toStrictEqual({
    inCopy: [{ set_secret: null }],
    onDisk: false,
    live: [{ set_secret: secret }],
  });
});

test('#writeDatabaseCopy keeps the token of an open sign-in out of the copy, and the sign-in in the live database', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const token = 'sign-in-token-for-a-copy-test';
  const at = '2026-10-01T00:00:00.000Z';

  await seedOAuthUser(ctx, 'user-1');

  await ctx.db
    .insertInto('session')
    .values({ id: 's-1', token, userId: 'user-1', expiresAt: at, createdAt: at, updatedAt: at })
    .execute();

  const copy = await writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'nightly',
    now: Date.now,
  });

  const live = await ctx.db.selectFrom('session').select('token').execute();
  const bytes = await Bun.file(copy.path).arrayBuffer();

  expect({ onDisk: Buffer.from(bytes).includes(token), live }).toStrictEqual({
    onDisk: false,
    live: [{ token }],
  });
});

test('#writeDatabaseCopy fails the open operations in the copy, and leaves them open in the live database', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({
    storage: {
      readUsage: () => Promise.resolve({ usedBytes: 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  const operationId = await seedOperation(ctx.db, {
    kind: 'shelf.build',
    params: {},
    targetId: null,
    state: 'queued',
    nowMs: 1_800_000_000_000,
  });

  const copy = await writeDatabaseCopy(ctx.db, {
    diskBudget: budget,
    dataDir: ctx.dataDir,
    name: 'nightly',
    now: () => 1_800_000_001_000,
  });

  const opened = new Database(copy.path, { readonly: true });

  onTestFinished(() => {
    opened.close();
  });

  const inCopy = opened.query('SELECT id, state, error_code, ended_at FROM operations').all();

  const live = await ctx.db.selectFrom('operations').select(['id', 'state']).execute();

  expect({ inCopy, live }).toStrictEqual({
    inCopy: [
      {
        id: operationId,
        state: 'failed',
        error_code: 'interrupted',
        ended_at: 1_800_000_001_000,
      },
    ],
    live: [{ id: operationId, state: 'queued' }],
  });
});

test('#writeConsistentCopy writes into an empty file that exists', async () => {
  const ctx = await setupTest();

  const path = join(ctx.dataDir, 'empty.sqlite');

  writeFileSync(path, '');

  await writeConsistentCopy(ctx.db, path);

  const opened = new Database(path, { readonly: true });

  onTestFinished(() => {
    opened.close();
  });

  const names = readNames(opened.query('SELECT name FROM kysely_migration ORDER BY name').all());

  expect(names).toStrictEqual(Object.keys(MIGRATIONS).toSorted());
});

test('#writeConsistentCopy writes a copy of an older schema that migrates forward on open', async () => {
  const ctx = await setupTest();

  const restored = join(ctx.dataDir, 'restored.sqlite');

  await createMigratedDatabaseFile(join(ctx.dataDir, 'older.sqlite'), '020_add_grantable_secrets');

  const older = createUnmigratedDatabase(join(ctx.dataDir, 'older.sqlite'));

  await writeConsistentCopy(older, restored);

  const db = await openDatabase(restored, Date.now);

  onTestFinished(() => db.destroy());

  await db.destroy();

  const opened = new Database(restored, { readonly: true });

  onTestFinished(() => {
    opened.close();
  });

  const names = readNames(opened.query('SELECT name FROM kysely_migration ORDER BY name').all());

  expect(names).toStrictEqual(Object.keys(MIGRATIONS).toSorted());
});

test('#writeConsistentCopy gives the copy a log ID of its own', async () => {
  const ctx = await setupTest();

  const path = join(ctx.dataDir, 'copy.sqlite');

  await writeConsistentCopy(ctx.db, path);

  const copy = await openDatabase(path, Date.now);

  onTestFinished(() => copy.destroy());

  const copyLogID = await copy.log.readLogID();
  const liveLogID = await ctx.db.log.readLogID();

  expect(copyLogID).not.toBe(liveLogID);
});

test('#removePartialDatabaseCopies removes the partial copies and their sidecars, and keeps the finished copy', () => {
  const prefix = formatRunPrefix(readRunOwner());
  const dataDir = mkdtempSync(join(tmpdir(), `${prefix}impd-db-copy-`));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  mkdirSync(join(dataDir, 'db-copies'));

  for (const name of ['a.sqlite', 'a.sqlite.partial', 'a.sqlite.partial-journal']) {
    writeFileSync(join(dataDir, 'db-copies', name), 'bytes');
  }

  removePartialDatabaseCopies(dataDir);

  expect(readdirSync(join(dataDir, 'db-copies'))).toStrictEqual(['a.sqlite']);
});

test('#removePartialDatabaseCopies does nothing when the folder does not exist', () => {
  const prefix = formatRunPrefix(readRunOwner());
  const dataDir = mkdtempSync(join(tmpdir(), `${prefix}impd-db-copy-`));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  expect(() => {
    removePartialDatabaseCopies(dataDir);
  }).not.toThrow();
});

test('#writeConsistentCopy gives each restore of one copy a log ID of its own', async () => {
  const ctx = await setupTest();

  const path = join(ctx.dataDir, 'copy.sqlite');
  const again = join(ctx.dataDir, 'copy-again.sqlite');

  await writeConsistentCopy(ctx.db, path);

  copyFileSync(path, again);

  const first = await openDatabase(path, Date.now);

  onTestFinished(() => first.destroy());

  const second = await openDatabase(again, Date.now);

  onTestFinished(() => second.destroy());

  const firstLogID = await first.log.readLogID();
  const secondLogID = await second.log.readLogID();

  expect(firstLogID).not.toBe(secondLogID);
});
