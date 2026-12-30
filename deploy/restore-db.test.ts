import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { openHostDatabase } from '@impz/daemon/host/impd/open-host-database';
import { CORE_MIGRATIONS, runMigrations } from '@impz/daemon/host/platform/db/run-migrations';
import { openPreClaimConversionDatabase } from '@impz/daemon/test-utils';
import { buildMigrationHistory } from '@impz/daemon/test-utils/platform/build-migration-history';
import { createUnmigratedDatabase } from '@impz/daemon/test-utils/platform/create-unmigrated-database';
import { seedLegacyStagedMove } from '@impz/daemon/test-utils/platform/seed-legacy-staged-move';
import { createStubZfsMount } from '@impz/scripts/test-utils/create-stub-zfs-mount';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';
import invariant from 'tiny-invariant';
import * as z from 'zod';

function setupTest() {
  const temp = createTempDir('imp-restore-db-');
  const stubsPath = join(temp.path, 'bin');
  const mountsPath = join(temp.path, 'mounts');

  // on a ZFS host the host's own data directory stays empty, and the files are on the dataset
  const dataPath = join(temp.path, 'data');
  const datasetPath = join(temp.path, 'dataset');

  for (const path of [stubsPath, mountsPath, dataPath, datasetPath]) {
    mkdirSync(path);
  }

  createStubBin(stubsPath, 'systemctl');

  const commands = join(temp.path, 'commands');

  mkdirSync(commands);

  for (const name of [
    'awk',
    'bash',
    'cat',
    'cp',
    'date',
    'flock',
    'ln',
    'mkdir',
    'mktemp',
    'mv',
    'rm',
    'rmdir',
    'sed',
    'sha256sum',
    'sqlite3',
    'sync',
    'tail',
    'touch',
    'readlink',
    'mountpoint',
    'dirname',
    'head',
    'tr',
    'basename',
    'realpath',
    'grep',
    'cut',
    'chmod',
    'sleep',
    'sort',
    'env',
    'bun',
  ]) {
    const binary = Bun.which(name);

    invariant(binary !== null, `missing ${name}`);
    symlinkSync(binary, join(commands, name));
  }

  const seal = (root: string, path: string) => {
    invariant(root.startsWith(temp.path));

    const directory = join(root, 'db/receipts');

    mkdirSync(directory, { recursive: true });

    const hash = createHash('sha256').update(readFileSync(path)).digest('hex');

    const wal = existsSync(`${path}-wal`)
      ? `-${createHash('sha256')
          .update(readFileSync(`${path}-wal`))
          .digest('hex')}`
      : '';

    writeFileSync(join(directory, hash + wal), '');
  };

  const copy = join(dataPath, 'db-copies/before.sqlite');
  const current = join(dataPath, 'db/imp.sqlite');

  const run = (source = copy) =>
    Bun.spawnSync(['bash', join(import.meta.dir, 'restore-db.sh'), source], {
      env: {
        PATH: `${stubsPath}:${commands}`,
        IMP_HOST_ENV_FILE: join(temp.path, 'imp-host.env'),
        IMP_HOST_DATA_DIR: dataPath,
      },
    });

  const database = {
    readMarker(path: string) {
      const db = new Database(path, { readonly: true });

      try {
        return z.object({ text: z.string() }).parse(db.query('SELECT text FROM marker').get()).text;
      } finally {
        db.close();
      }
    },
    writeDatabase(
      path: string,
      text: string,
      version: 'legacy' | 'current' | 'converted' = 'legacy',
    ) {
      mkdirSync(join(path, '..'), { recursive: true });
      rmSync(path, { force: true });

      const db = new Database(path);

      const hasClaims = version !== 'legacy';
      const history = hasClaims ? 'current' : 'legacy';

      try {
        db.run(`
        CREATE TABLE marker(text);
        ${buildMigrationHistory(history)}
        ${version === 'current' ? "DELETE FROM kysely_migration WHERE name='090_convert_move_and_builder_claims';" : ''}
        ${
          hasClaims
            ? `
          CREATE TABLE artifacts (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','checkpoint-history','backup','watchdog')),
            storage_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL, parts TEXT NOT NULL,
            size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL,
            meta TEXT
          );
          CREATE TABLE image_file_metadata (
            files_id TEXT NOT NULL PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
            ref TEXT NOT NULL,
            arch TEXT NOT NULL CHECK (arch IN ('x86_64', 'arm64'))
          );
        `
            : ''
        }
        CREATE TABLE imps(id TEXT PRIMARY KEY, name TEXT, move_state TEXT, move_ticket_id TEXT
          ${hasClaims ? ', claim_feature TEXT, claim_key TEXT, claim_owner_may TEXT' : ''});
        ${
          hasClaims
            ? `
          ALTER TABLE imps ADD COLUMN disk_changed_at_ms INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE backup_disk_revisions (
            imp_id TEXT NOT NULL UNIQUE REFERENCES imps(id) ON DELETE CASCADE,
            revision INTEGER PRIMARY KEY AUTOINCREMENT
          );
          CREATE TABLE backup_last_success (
            id INTEGER PRIMARY KEY NOT NULL CHECK(id=1),
            snapshot_id TEXT NOT NULL,
            finished_at_ms INTEGER NOT NULL
          );
          CREATE TRIGGER backup_imp_added AFTER INSERT ON imps BEGIN
            INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id);
          END;
          CREATE TRIGGER backup_disk_changed AFTER UPDATE OF disk_changed_at_ms ON imps BEGIN
            INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id)
            ON CONFLICT (imp_id) DO UPDATE SET revision = excluded.revision;
          END;
          CREATE TABLE saved_services (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        run TEXT NOT NULL,
        services TEXT NOT NULL CHECK (json_valid(services) AND json_type(services) = 'array')
      );
          CREATE TABLE unsettled_addresses (
        imp_id TEXT NOT NULL REFERENCES imps(id) ON DELETE CASCADE,
        service TEXT NOT NULL,
        attempt TEXT NOT NULL,
        former_port INTEGER CHECK (former_port BETWEEN 1 AND 65535),
        kind TEXT NOT NULL CHECK (kind IN ('add', 'remove')),
        may_have_sent INTEGER NOT NULL DEFAULT 0 CHECK (may_have_sent IN (0, 1)),
        PRIMARY KEY (imp_id, service)
      );
          CREATE TABLE saved_sessions (
            imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
            run TEXT NOT NULL,
            sessions TEXT NOT NULL
          );
          CREATE TABLE session_log_folders (
            imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
            folder TEXT NOT NULL UNIQUE CHECK (length(folder) = 32 AND folder NOT GLOB '*[^0-9a-f]*'),
            legacy INTEGER NOT NULL CHECK (legacy IN (0, 1))
          );
        `
            : ''
        }
        CREATE TABLE move_send_tickets(id TEXT PRIMARY KEY, imp_id TEXT, phase TEXT, done_at INTEGER);
        CREATE TABLE move_send_outcomes(ticket_id TEXT PRIMARY KEY REFERENCES move_send_tickets(id), outcome TEXT, at_ms INTEGER);
        CREATE TABLE move_handovers(ticket_id TEXT PRIMARY KEY,imp_id TEXT,at_ms INTEGER);
        CREATE TABLE move_lineage(id INTEGER PRIMARY KEY, lineage TEXT);
        INSERT INTO move_lineage VALUES(1,'0123456789abcdef0123456789abcdef');
        CREATE TRIGGER keep_handover BEFORE DELETE ON move_handovers BEGIN SELECT RAISE(ABORT,'keep'); END;
CREATE TRIGGER freeze_handover BEFORE UPDATE ON move_handovers BEGIN SELECT RAISE(ABORT,'freeze'); END;
CREATE TRIGGER retain_handover AFTER INSERT ON move_send_outcomes WHEN NEW.outcome='moved' BEGIN
          INSERT INTO move_handovers VALUES(NEW.ticket_id,(SELECT imp_id FROM move_send_tickets WHERE id=NEW.ticket_id),NEW.at_ms);
        END;
      `);

        db.query('INSERT INTO marker VALUES (?)').run(text);
      } finally {
        db.close();
      }
    },
    change(path: string, sql: string) {
      const db = new Database(path);

      try {
        db.run(sql);
      } finally {
        db.close();
      }
    },
    readDatabase(path: string) {
      return ['', '-wal', '-shm'].map((suffix) => readFileSync(`${path}${suffix}`));
    },
  };

  const writePair = (version: 'legacy' | 'current' | 'converted' = 'legacy') => {
    writeFileSync(join(temp.path, 'imp-host.env'), 'IMP_STORAGE_BACKEND=xfs\n');

    database.writeDatabase(current, 'current', version);
    database.writeDatabase(copy, 'copy', version);
    database.change(copy, "INSERT INTO imps (id, name) VALUES ('seed','maple')");

    seal(dataPath, copy);
  };

  const recordCopy = (began: number) => {
    mkdirSync(join(dataPath, 'tailnet-names'), { recursive: true });
    writeFileSync(join(dataPath, 'tailnet-names/host-id'), '0123456789abcdef0123456789abcdef');

    const receipt = Bun.spawnSync([
      'bash',
      join(import.meta.dir, 'lib/record-upgrade-copy.sh'),
      copy,
      String(began),
    ]);

    if (receipt.exitCode !== 0) {
      throw new Error(receipt.stderr.toString());
    }
  };

  const writeJournal = (path: string, sql: string) => {
    const file = join(temp.path, 'writer.sqlite');

    copyFileSync(path, file);

    const writer = new Database(file);

    try {
      writer.run('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
      writer.run(sql);

      copyFileSync(file, path);
      copyFileSync(`${file}-wal`, `${path}-wal`);
      copyFileSync(`${file}-shm`, `${path}-shm`);
    } finally {
      writer.close();
    }
  };

  const makeLegacy = () => {
    database.change(
      copy,
      'DROP TRIGGER retain_handover; DROP TABLE move_lineage; DROP TABLE move_handovers',
    );
  };

  return {
    commands,
    seal,
    makeLegacy,
    ...database,
    writeJournal,
    recordCopy,
    writePair,
    run,
    copy,
    current,

    stubsPath,
    mountsPath,
    dataPath,
    datasetPath,
    envFile: join(temp.path, 'imp-host.env'),
    env: {
      PATH: `${stubsPath}:${commands}`,
      TMPDIR: mountsPath,
      IMP_HOST_ENV_FILE: join(temp.path, 'imp-host.env'),
      IMP_HOST_DATA_DIR: dataPath,
    },
    writeFiles: (root: string, files: Readonly<Record<string, string>>) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(root, name, '..'), { recursive: true });

        database.writeDatabase(join(root, name), text);

        if (name !== 'db/imp.sqlite') {
          seal(root, join(root, name));
        }
      }
    },

    // every file below a directory with its text, the time and random part of a saved set left out
    readFiles: (root: string) =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.parentPath.endsWith('/receipts'))
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => ({
          path: path.slice(root.length + 1).replace(/before-restore-[^\/]+/v, 'before-restore'),
          text: database.readMarker(path),
        }))
        .toSorted((one, other) =>
          `${one.path} ${one.text}`.localeCompare(`${other.path} ${other.text}`),
        ),
    readCalls: () => formatStubCalls(readStubCalls(stubsPath)),
  };
}

test('it puts the copy back on an XFS host while imp-host is stopped, and saves the database it replaces', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\nIMP_ZFS_ROOT=\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);

  expect(ctx.readCalls()).toBe('systemctl stop imp-host\nsystemctl start imp-host\n');
});

test('it puts the copy back on the dataset of a ZFS host, and leaves nothing mounted or on the host', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });

  expect(ctx.readFiles(ctx.datasetPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);

  expect(readdirSync(ctx.dataPath)).toStrictEqual([]);
  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);

  expect(ctx.readCalls().replaceAll(/\S+\/mounts\/\S+/gv, '<mount>')).toBe(
    [
      'mount -t zfs tank/imp <mount>',
      'systemctl stop imp-host',
      'umount <mount>',
      'systemctl start imp-host',
      '',
    ].join('\n'),
  );
});

test('it puts the same copy back a second time on an XFS host, and keeps both databases it replaced', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  ctx.writeFiles(ctx.dataPath, { 'db/imp.sqlite': 'upgraded again' });

  const second = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(second.exitCode).toBe(0);

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded again' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);
});

test('it puts the same copy back a second time on a ZFS host, and keeps both databases it replaced', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  ctx.writeFiles(ctx.datasetPath, { 'db/imp.sqlite': 'upgraded again' });

  const second = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(second.exitCode).toBe(0);

  expect(ctx.readFiles(ctx.datasetPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded again' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);
});

test('it puts back a copy that was kept outside the data directory, readable by root alone', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, { 'db/imp.sqlite': 'upgraded' });
  ctx.writeDatabase(join(ctx.stubsPath, 'kept.sqlite'), 'kept copy');
  ctx.seal(ctx.datasetPath, join(ctx.stubsPath, 'kept.sqlite'));

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.stubsPath, 'kept.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(0);
  expect(ctx.readMarker(join(ctx.datasetPath, 'db/imp.sqlite'))).toBe('kept copy');
  expect(statSync(join(ctx.datasetPath, 'db/imp.sqlite')).mode & 0o777).toBe(0o600);
});

test('it puts back an earlier saved database', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'older',
    'db/before-restore-1/imp.sqlite': 'upgraded',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db/before-restore-1/imp.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db/before-restore/imp.sqlite', text: 'older' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/imp.sqlite', text: 'upgraded' },
  ]);
});

test('it leaves imp-host running when an XFS host has no such copy', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, { 'db/imp.sqlite': 'upgraded' });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/gone.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: `restore-db: no ${ctx.dataPath}/db-copies/gone.sqlite on this host, whose storage is xfs\nrestore-db: failed; nothing changed\n`,
  });

  expect(ctx.readCalls()).toBe('');
  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([{ path: 'db/imp.sqlite', text: 'upgraded' }]);
});

test('it leaves imp-host running and nothing mounted when a ZFS host has no such copy', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, { 'db/imp.sqlite': 'upgraded' });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/gone.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).not.toInclude('systemctl');
  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);
});

test('it leaves imp-host running when the dataset cannot be mounted', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/gone\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      "filesystem 'tank/gone' cannot be mounted: No such file or directory\nrestore-db: cannot mount tank/gone\nrestore-db: failed; nothing changed\n",
  });

  expect(ctx.readCalls()).not.toInclude('systemctl');
  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);
});

test.each([
  {
    env: 'IMP_STORAGE_BACKEND=zfs\n',
    refusal: 'says IMP_STORAGE_BACKEND=zfs with no IMP_ZFS_ROOT',
  },
  {
    env: 'IMP_STORAGE_BACKEND=btrfs\n',
    refusal: 'says IMP_STORAGE_BACKEND=btrfs; want xfs or zfs',
  },
])('it leaves imp-host running when the env file $refusal', (row) => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, row.env);

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: `restore-db: ${ctx.envFile} ${row.refusal}\nrestore-db: failed; nothing changed\n`,
  });

  expect(ctx.readCalls()).toBe('');
});

test('it starts imp-host on the database as it was when that database cannot be saved', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'sync', {
    script: '#!/bin/bash\ncase "$2" in *before-restore*) echo "sync: no space" >&2; exit 1 ;; esac',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      'sync: no space\nrestore-db: failed; the database is as it was, starting imp-host again\n',
  });

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(
    readdirSync(join(ctx.dataPath, 'db')).filter((name) => name.startsWith('imp')),
  ).toIncludeSameMembers(['imp.sqlite']);
});

test('it finishes on a second run after one that failed between the old database and the copy', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  ctx.writeJournal(
    ctx.current,
    "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('new','pine','accepted'); INSERT INTO move_send_outcomes VALUES('new','moved',7);UPDATE marker SET text='committed'",
  );

  const before = ctx.readDatabase(ctx.current);

  createStubBin(ctx.stubsPath, 'mv', { script: '#!/bin/bash\nexit 1' });

  const first = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  rmSync(join(ctx.stubsPath, 'mv'));

  const folder = join(ctx.dataPath, 'db');

  const saved = readdirSync(folder)
    .filter((name) => name.startsWith('before-restore-'))
    .join('');

  const retained = ctx.readDatabase(join(folder, saved, 'imp.sqlite'));
  const marker = ctx.readMarker(ctx.current);

  const second = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect([first.exitCode, second.exitCode]).toStrictEqual([1, 0]);
  expect(first.stderr.toString()).toInclude('run this again');

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(retained).toStrictEqual(before);
  expect(marker).toBe('committed');
  expect(ctx.readMarker(ctx.current)).toBe('copy');
  expect(readdirSync(folder).filter((name) => name.startsWith('before-restore-'))).toHaveLength(2);

  ctx.change(ctx.copy, "INSERT INTO imps (id, name) VALUES ('pine','sapling')");
  ctx.seal(ctx.dataPath, ctx.copy);

  expect(ctx.run().stderr.toString()).toInclude('sapling (pine) was handed over');
});

test('it fails, saying the copy is in place, when imp-host does not start on it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'systemctl', {
    script: '#!/bin/bash\n[ "$1" != start ]',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'but imp-host did not start; see journalctl -u imp-host',
  );

  expect(ctx.readMarker(join(ctx.dataPath, 'db/imp.sqlite'))).toBe('copy');
});

test('it starts imp-host again and leaves nothing mounted when the terminal goes away during the stop', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  // the stand-in runs below its call recorder, whose parent is the script
  createStubBin(ctx.stubsPath, 'systemctl', {
    script:
      '#!/bin/bash\n[ "$1" = stop ] || exit 0\nread -r _ _ _ script _ < "/proc/$PPID/stat"\nkill -HUP "$script"',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(129);

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);

  expect(ctx.readFiles(ctx.datasetPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/imp.sqlite', text: 'upgraded' },
  ]);
});

test('it starts imp-host again after a failed stop when it cannot print', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'systemctl', { script: '#!/bin/bash\n[ "$1" != stop ]' });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      'exec bash "$0" "$1" 2> /dev/full',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);
});

test('it says the copy is in place, and where the replaced database is, when it fails after the swap', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'sync', {
    script: '#!/bin/bash\ncase "$2" in */db) exit 1 ;; esac',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replace(/before-restore-\S+/v, 'before-restore')).toBe(
    `restore-db: failed after it put ${ctx.dataPath}/db-copies/before.sqlite in place, starting imp-host on it; the database it replaced is in ${ctx.dataPath}/db/before-restore\n`,
  );

  expect(ctx.readCalls()).toEndWith('systemctl start imp-host\n');
  expect(ctx.readMarker(join(ctx.datasetPath, 'db/imp.sqlite'))).toBe('copy');
});

test('it refuses to run without a copy, with its usage', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(['bash', new URL('restore-db.sh', import.meta.url).pathname], {
    env: ctx.env,
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 2,
    stderr: `usage: restore-db.sh <copy>, such as ${ctx.dataPath}/db-copies/before-upgrade.sqlite\n`,
  });
});

test('it names a removed imp handed over after the copy and leaves the committed WAL untouched', () => {
  const ctx = setupTest();

  ctx.writePair();

  ctx.writeJournal(
    ctx.current,
    "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('new','seed','accepted'); INSERT INTO move_send_outcomes VALUES('new','moved',7)",
  );

  const before = ctx.readDatabase(ctx.current);
  const result = ctx.run();

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    calls: ctx.readCalls(),
  }).toStrictEqual({
    exitCode: 1,
    stderr: expect.toInclude('maple (seed) was handed over'),
    calls: 'systemctl stop imp-host\n',
  });

  expect(ctx.readDatabase(ctx.current)).toStrictEqual(before);

  expect(readdirSync(join(ctx.dataPath, 'db'))).toIncludeSameMembers([
    'imp.sqlite',
    'receipts',
    'imp.sqlite-shm',
    'imp.sqlite-wal',
  ]);
});

test('it saves a replaced database with both sidecars and installs the journal of the saved copy', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.writeJournal(ctx.current, "UPDATE marker SET text='upgraded'");

  const before = ctx.readDatabase(ctx.current);

  ctx.writeJournal(ctx.copy, "UPDATE marker SET text='committed copy'");
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(0);

  const directory = join(ctx.dataPath, 'db');

  const saved = readdirSync(directory)
    .filter((name) => name.startsWith('before-restore-'))
    .join('');

  expect(ctx.readDatabase(join(directory, saved, 'imp.sqlite'))).toStrictEqual(before);
  expect(ctx.readMarker(ctx.current)).toBe('committed copy');
});

test.each(['moved', 'removing', 'removed'])(
  'it refuses a new ticket in phase %s after an earlier recorded handover of the same imp',
  (phase) => {
    const ctx = setupTest();

    ctx.writePair();
    ctx.change(ctx.copy, "INSERT INTO move_handovers VALUES('first','seed',1)");

    ctx.change(
      ctx.current,
      `CREATE TABLE send_tickets(id,imp_id,phase); INSERT INTO send_tickets VALUES('first','seed','removed'),('second','seed','${phase}')`,
    );

    const result = ctx.run();

    expect(result.stderr.toString()).toInclude('maple (seed) was handed over');
    expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  },
);

test('it refuses a copied open ticket after the target took the imp', () => {
  const ctx = setupTest();

  ctx.writePair();

  ctx.change(
    ctx.copy,
    "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('same','seed','open')",
  );

  ctx.change(
    ctx.current,
    "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('same','seed','accepted'); INSERT INTO move_send_outcomes VALUES('same','moved',7)",
  );

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('maple (seed) was handed over');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it preserves handovers of other imps across a successful restore and rejects an older copy', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.change(ctx.current, "INSERT INTO move_handovers VALUES('pruned','cedar',1)");
  ctx.run();
  ctx.change(ctx.copy, "INSERT INTO imps (id, name) VALUES ('cedar','forest')");

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('forest (cedar) was handed over');

  expect(ctx.readCalls()).toBe(
    'systemctl stop imp-host\nsystemctl start imp-host\nsystemctl stop imp-host\n',
  );
});

test('it allows a previously recorded handover, an aborted ticket and a removed unrelated imp', () => {
  const ctx = setupTest();

  ctx.writePair();

  ctx.change(
    ctx.current,
    "INSERT INTO move_handovers VALUES('old','seed',1),('unrelated','forest',2); INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('closed','seed','open'),('active','seed','committed'); INSERT INTO move_send_outcomes VALUES('closed','aborted',3),('active','moved',4)",
  );

  ctx.change(
    ctx.copy,
    "INSERT INTO move_handovers VALUES('old','seed',1); INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('active','seed','committed'); INSERT INTO move_send_outcomes VALUES('active','moved',4); UPDATE imps SET move_state='moved'",
  );

  ctx.change(
    ctx.current,
    "INSERT INTO imps(id,name,move_state,move_ticket_id) VALUES('seed','maple','moved',NULL)",
  );

  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  using restored = new Database(ctx.current, { readonly: true });

  const history = restored
    .query('SELECT ticket_id, imp_id, at_ms FROM move_handovers ORDER BY at_ms')
    .all();

  expect({ exitCode: result.exitCode, marker: ctx.readMarker(ctx.current), history }).toStrictEqual(
    {
      exitCode: 0,
      marker: 'copy',
      history: [
        { ticket_id: 'old', imp_id: 'seed', at_ms: 1 },
        { ticket_id: 'unrelated', imp_id: 'forest', at_ms: 2 },
        { ticket_id: 'active', imp_id: 'seed', at_ms: 4 },
      ],
    },
  );
});

test.each([
  { side: 'copy', database: 'saved copy' },
  { side: 'current', database: 'current database' },
] as const)(
  'it refuses an unresolved post-078 handover in the $database despite a shared finished handover',
  (fixture) => {
    const ctx = setupTest();

    ctx.writePair('current');

    const finished = `
      INSERT INTO move_send_tickets(id,imp_id,phase,done_at) VALUES('finished','seed','committed',8);
      INSERT INTO move_send_outcomes VALUES('finished','moved',7)`;

    ctx.change(ctx.current, finished);
    ctx.change(ctx.copy, finished);
    ctx.change(ctx.current, "INSERT INTO imps(id,name) VALUES('seed','maple')");
    ctx.change(ctx[fixture.side], "UPDATE imps SET move_state='moved' WHERE id='seed'");
    ctx.seal(ctx.dataPath, ctx.copy);

    createStubBin(ctx.stubsPath, 'mv', {
      script: '#!/bin/bash\necho "restore-fixture: swap reached" >&2\nexit 79',
    });

    const directory = join(ctx.dataPath, 'db');
    const before = readFileSync(ctx.current);
    const copy = readFileSync(ctx.copy);
    const entries = readdirSync(directory).toSorted();
    const result = ctx.run();

    expect({
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      calls: ctx.readCalls(),
      current: readFileSync(ctx.current),
      copy: readFileSync(ctx.copy),
      entries: readdirSync(directory).toSorted(),
    }).toStrictEqual({
      exitCode: 1,
      stdout: '',
      stderr: [
        'ok',
        'ok',
        `restore-db: imp maple (seed) in the ${fixture.database} has an unresolved handover`,
        'delete',
        'restore-db: cannot verify handover history',
        'restore-db: ownership is uncertain. Keep imp-host stopped. Prevent every possible owner from starting these imps and reconcile ownership offline before starting one copy of each.',
        '',
      ].join('\n'),
      calls: 'systemctl stop imp-host\n',
      current: before,
      copy,
      entries,
    });
  },
);

test.each([
  {
    fault: 'different host',
    sql: "UPDATE move_lineage SET lineage='1123456789abcdef0123456789abcdef'",
  },
  { fault: 'absent history', sql: 'DROP TABLE move_handovers' },
  { fault: 'missing trigger', sql: 'DROP TRIGGER retain_handover' },
  {
    fault: 'lost delete guard after pruning',
    sql: "INSERT INTO move_handovers VALUES('lost','seed',5); DROP TRIGGER keep_handover; DELETE FROM move_handovers",
  },
  {
    fault: 'lost update guard after pruning',
    sql: "INSERT INTO move_handovers VALUES('lost','seed',5); DROP TRIGGER freeze_handover; UPDATE move_handovers SET imp_id='other'",
  },
  {
    fault: 'accept without outcome',
    sql: "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('cut','seed','accepted')",
  },
  {
    fault: 'unknown migration',
    sql: "INSERT INTO kysely_migration VALUES('082_unknown','2026-01-02')",
  },
  {
    fault: 'ambiguous old stream',
    sql: "INSERT INTO imps (id, name, move_state) VALUES ('seed','maple','moved')",
  },
])('it keeps the host stopped on $fault', (row) => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.change(ctx.current, row.sql);

  const result = ctx.run();

  expect({
    exitCode: result.exitCode,
    calls: ctx.readCalls(),
    marker: ctx.readMarker(ctx.current),
  }).toStrictEqual({
    exitCode: 1,
    calls: 'systemctl stop imp-host\n',
    marker: 'current',
  });
});

test('it refuses an unreadable current database without replacing it', () => {
  const ctx = setupTest();

  ctx.writePair();

  writeFileSync(ctx.current, 'damaged');

  const result = ctx.run();

  expect({
    exitCode: result.exitCode,
    calls: ctx.readCalls(),
    database: readFileSync(ctx.current, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    calls: 'systemctl stop imp-host\n',
    database: 'damaged',
  });
});

test('it authorizes the preceding release copy and retains later handovers through another upgrade', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();
  ctx.recordCopy(Math.floor(Date.now() / 1000));
  ctx.run();

  ctx.change(
    ctx.current,
    "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('late','seed','committed'); INSERT INTO move_send_outcomes VALUES('late','moved',10); DELETE FROM move_send_outcomes; DELETE FROM move_send_tickets",
  );

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('maple (seed) was handed over');

  expect(ctx.readCalls()).toBe(
    'systemctl stop imp-host\nsystemctl start imp-host\nsystemctl stop imp-host\n',
  );
});

test.each([604_801, -600])('it refuses a legacy receipt aged %s seconds', (age) => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();
  ctx.recordCopy(Math.floor(Date.now() / 1000) - age);

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it refuses a legacy copy carrying a journal outside its receipt', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();
  ctx.change(ctx.copy, 'PRAGMA journal_mode=WAL');
  ctx.recordCopy(Math.floor(Date.now() / 1000));
  ctx.writeJournal(ctx.copy, "UPDATE marker SET text='unrecorded'");

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it refuses an upgrade receipt from a different host', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();
  ctx.recordCopy(Math.floor(Date.now() / 1000));

  writeFileSync(join(ctx.dataPath, 'tailnet-names/host-id'), '0123456789abcdef0123456789abcdee');

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it refuses a legacy copy without a recorded upgrade', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it refuses an altered legacy copy', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();
  ctx.recordCopy(Math.floor(Date.now() / 1000));
  ctx.change(ctx.copy, "UPDATE marker SET text='changed'");

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it rejects a legacy receipt after the database was replaced on the same host', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();
  ctx.recordCopy(Math.floor(Date.now() / 1000));
  ctx.writeDatabase(ctx.current, 'replacement');

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readMarker(ctx.current)).toBe('replacement');
});

test('it refuses a copy edited to claim a later handover', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.change(ctx.current, "INSERT INTO move_handovers VALUES('after','seed',1)");
  ctx.change(ctx.copy, "INSERT INTO move_handovers VALUES('after','seed',1)");

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it checks the copy in the recorded image after the release tag changes', () => {
  const ctx = setupTest();

  ctx.writePair();

  const image = 'a'.repeat(64);

  writeFileSync(join(ctx.dataPath, 'db/restore-image'), image);
  rmSync(join(ctx.commands, 'sqlite3'));

  createStubBin(ctx.stubsPath, 'podman', {
    script: `#!/bin/bash
[ "\${11}" = "${image}" ] || exit 88
cd "\${8%:/work}" || exit 90
shift 12
exec ${Bun.which('sqlite3')} "$@"`,
  });

  const result = ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readMarker(ctx.current)).toBe('copy');
});

test('it retains a WAL-only handover when killed just before the rename', () => {
  const ctx = setupTest();

  ctx.writePair();

  ctx.writeJournal(
    ctx.current,
    "INSERT INTO move_send_tickets(id,imp_id,phase) VALUES('new','pine','accepted'); INSERT INTO move_send_outcomes VALUES('new','moved',7);UPDATE marker SET text='committed'",
  );

  writeFileSync(join(ctx.stubsPath, 'mv'), '#!/bin/bash\nkill -KILL "$PPID"\n', { mode: 0o755 });

  const cut = ctx.run();

  rmSync(join(ctx.stubsPath, 'mv'));

  ctx.change(ctx.copy, "INSERT INTO imps (id, name) VALUES ('pine','sapling')");
  ctx.seal(ctx.dataPath, ctx.copy);

  expect(cut.signalCode).toBe('SIGKILL');
  expect(ctx.readMarker(ctx.current)).toBe('committed');
  expect(ctx.run().stderr.toString()).toInclude('sapling (pine) was handed over');
});

test('it refuses a rewind to the bytes from before the receipt even on the same inode', () => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.makeLegacy();

  const original = readFileSync(ctx.current);
  const inode = statSync(ctx.current).ino;

  ctx.recordCopy(Math.floor(Date.now() / 1000));
  ctx.change(ctx.current, "INSERT INTO move_handovers VALUES('gone','seed',6)");

  writeFileSync(ctx.current, original);

  const result = ctx.run();

  expect(statSync(ctx.current).ino).toBe(inode);
  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
});

test('it restores two databases with the complete daemon and durable migration histories', () => {
  const ctx = setupTest();

  ctx.writePair('current');

  const result = ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readMarker(ctx.current)).toBe('copy');
});

test('it disregards retired move marks on converted databases', () => {
  const ctx = setupTest();

  ctx.writePair('converted');
  ctx.change(ctx.copy, "UPDATE imps SET move_state='moved' WHERE id='seed'");
  ctx.seal(ctx.dataPath, ctx.copy);

  expect(ctx.run().exitCode).toBe(0);
  expect(ctx.readMarker(ctx.current)).toBe('copy');
});

test('it refuses to restore an unresolved claim despite earlier handover history for the same imp', () => {
  const ctx = setupTest();

  ctx.writePair('converted');

  ctx.change(
    ctx.copy,
    `UPDATE imps
    SET claim_feature='moves', claim_key='uncertain/seed', claim_owner_may='keep' WHERE id='seed';
    INSERT INTO move_handovers VALUES('old','seed',7)`,
  );

  ctx.change(ctx.current, "INSERT INTO move_handovers VALUES('old','seed',7)");
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.stderr.toString()).toInclude(
    'restore-db: imp maple (seed) in the saved copy has an unresolved handover',
  );

  expect(ctx.readMarker(ctx.current)).toBe('current');
});

test('it rolls back migration 084 to a verified migration 083 copy', () => {
  const ctx = setupTest();

  ctx.writePair('current');
  ctx.change(ctx.current, "DELETE FROM kysely_migration WHERE name > '084_label_file_holds'");
  ctx.change(ctx.copy, "DELETE FROM kysely_migration WHERE name > '083_add_imp_claim'");
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect({
    exitCode: result.exitCode,
    calls: ctx.readCalls(),
    marker: ctx.readMarker(ctx.current),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    calls: 'systemctl stop imp-host\nsystemctl start imp-host\n',
    marker: 'copy',
    stderr: '',
  });
});

test.each([
  { from: '085_add_artifact_arrivals', to: '084_label_file_holds' },
  { from: '086_add_image_file_metadata', to: '085_add_artifact_arrivals' },
  { from: '087_add_session_storage', to: '086_add_image_file_metadata' },
  { from: '088_add_backup_and_watchdog_files', to: '087_add_session_storage' },
  { from: '089_add_guest_services', to: '088_add_backup_and_watchdog_files' },
  { from: '090_convert_move_and_builder_claims', to: '089_add_guest_services' },
])('it rolls back $from to a verified $to copy', (row) => {
  const ctx = setupTest();

  ctx.writePair('converted');
  ctx.change(ctx.current, `DELETE FROM kysely_migration WHERE name > '${row.from}'`);
  ctx.change(ctx.copy, `DELETE FROM kysely_migration WHERE name > '${row.to}'`);
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect({
    exitCode: result.exitCode,
    calls: ctx.readCalls(),
    marker: ctx.readMarker(ctx.current),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    calls: 'systemctl stop imp-host\nsystemctl start imp-host\n',
    marker: 'copy',
    stderr: '',
  });
});

test.each([
  { from: '085_add_artifact_arrivals', to: '084_label_file_holds' },
  { from: '086_add_image_file_metadata', to: '085_add_artifact_arrivals' },
  { from: '087_add_session_storage', to: '086_add_image_file_metadata' },
  { from: '088_add_backup_and_watchdog_files', to: '087_add_session_storage' },
  { from: '089_add_guest_services', to: '088_add_backup_and_watchdog_files' },
  { from: '090_convert_move_and_builder_claims', to: '089_add_guest_services' },
])('it undoes a rollback to $to using the $from database the restore saved', (row) => {
  const ctx = setupTest();

  ctx.writePair('converted');
  ctx.change(ctx.current, `DELETE FROM kysely_migration WHERE name > '${row.from}'`);
  ctx.change(ctx.copy, `DELETE FROM kysely_migration WHERE name > '${row.to}'`);
  ctx.seal(ctx.dataPath, ctx.copy);

  const rollback = ctx.run();

  expect(rollback.exitCode).toBe(0);
  expect(ctx.readMarker(ctx.current)).toBe('copy');

  const directory = join(ctx.dataPath, 'db');
  const saved = readdirSync(directory).find((name) => name.startsWith('before-restore-'));

  invariant(saved !== undefined);

  const undo = ctx.run(join(directory, saved, 'imp.sqlite'));

  expect({
    exitCode: undo.exitCode,
    calls: ctx.readCalls(),
    marker: ctx.readMarker(ctx.current),
    stderr: undo.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    calls: 'systemctl stop imp-host\nsystemctl start imp-host\n'.repeat(2),
    marker: 'current',
    stderr: '',
  });
});

test('it refuses to undo a migration 088 rollback after a handover moves an imp in the saved database', () => {
  const ctx = setupTest();

  ctx.writePair('current');
  ctx.change(ctx.current, "INSERT INTO imps (id, name) VALUES ('seed','maple')");
  ctx.change(ctx.copy, "DELETE FROM kysely_migration WHERE name > '087_add_session_storage'");
  ctx.seal(ctx.dataPath, ctx.copy);

  const rollback = ctx.run();

  expect(rollback.exitCode, rollback.stderr.toString()).toBe(0);

  const directory = join(ctx.dataPath, 'db');
  const saved = readdirSync(directory).find((name) => name.startsWith('before-restore-'));

  invariant(saved !== undefined);

  ctx.change(ctx.current, "INSERT INTO move_handovers VALUES('later','seed',7)");

  const before = { inode: statSync(ctx.current).ino, bytes: readFileSync(ctx.current) };
  const undo = ctx.run(join(directory, saved, 'imp.sqlite'));

  expect({
    exitCode: undo.exitCode,
    calls: ctx.readCalls(),
    message: undo.stderr.toString(),
    inode: statSync(ctx.current).ino,
    bytes: readFileSync(ctx.current),
  }).toStrictEqual({
    exitCode: 1,
    calls: 'systemctl stop imp-host\nsystemctl start imp-host\nsystemctl stop imp-host\n',
    message: expect.toInclude('maple (seed) was handed over after the copy'),
    ...before,
  });
});

test.each([
  {
    migration: '086_add_image_file_metadata',
    table: 'image_file_metadata',
    change: 'DROP TABLE image_file_metadata',
  },
  {
    migration: '086_add_image_file_metadata',
    table: 'image_file_metadata',
    change: 'ALTER TABLE image_file_metadata DROP COLUMN arch',
  },
  {
    migration: '086_add_image_file_metadata',
    table: 'image_file_metadata',
    change: `DROP TABLE image_file_metadata;
       CREATE TABLE image_file_metadata (files_id TEXT NOT NULL PRIMARY KEY, ref TEXT NOT NULL, arch TEXT NOT NULL)`,
  },
  {
    migration: '087_add_session_storage',
    table: 'saved_sessions',
    change:
      'DROP TABLE saved_sessions; CREATE TABLE saved_sessions (imp_id TEXT NOT NULL PRIMARY KEY, run TEXT NOT NULL, sessions TEXT NOT NULL)',
  },
  {
    migration: '087_add_session_storage',
    table: 'session_log_folders',
    change: 'DROP TABLE session_log_folders',
  },
  {
    migration: '087_add_session_storage',
    table: 'session_log_folders',
    change:
      'DROP TABLE session_log_folders; CREATE TABLE session_log_folders (imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE, folder TEXT NOT NULL, legacy INTEGER NOT NULL)',
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: 'DROP TABLE backup_disk_revisions',
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: 'DROP TABLE backup_last_success',
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: 'DROP TRIGGER backup_imp_added',
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: 'DROP TRIGGER backup_disk_changed',
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: `DROP TRIGGER backup_disk_changed;
       CREATE TRIGGER backup_disk_changed AFTER UPDATE OF disk_changed_at_ms ON imps BEGIN
         SELECT 'backup_disk_revisions';
       END`,
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: `DROP TRIGGER backup_disk_changed;
       CREATE TRIGGER backup_disk_changed AFTER UPDATE OF disk_changed_at_ms ON imps BEGIN
         INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id)
         ON CONFLICT (imp_id) DO UPDATE SET revision = backup_disk_revisions.revision;
       END`,
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: `DROP TABLE backup_disk_revisions;
       CREATE TABLE backup_disk_revisions (
         imp_id TEXT NOT NULL REFERENCES imps(id) ON DELETE CASCADE,
         revision INTEGER PRIMARY KEY AUTOINCREMENT
       )`,
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change:
      "DROP TABLE artifacts; CREATE TABLE artifacts (id TEXT PRIMARY KEY, kind TEXT CHECK(kind IN ('image')))",
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: `DROP TABLE artifacts;
       CREATE TABLE artifacts (
         id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','checkpoint-history')),
         storage_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state NOT IN ('backup','watchdog')),
         parts TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
         last_used_at INTEGER NOT NULL, meta TEXT
       )`,
  },
  {
    migration: '088_add_backup_and_watchdog_files',
    table: '088 backup files',
    change: `CREATE TRIGGER ignore_watchdog BEFORE INSERT ON artifacts
       WHEN NEW.kind='watchdog' BEGIN SELECT RAISE(IGNORE); END`,
  },
  {
    migration: '089_add_guest_services',
    table: 'saved_services',
    change: 'DROP TABLE saved_services',
  },
  {
    migration: '089_add_guest_services',
    table: 'unsettled_addresses',
    change: 'ALTER TABLE unsettled_addresses DROP COLUMN may_have_sent',
  },
  {
    migration: '089_add_guest_services',
    table: 'saved_services',
    change:
      'DROP TABLE saved_services; CREATE TABLE saved_services (imp_id TEXT NOT NULL PRIMARY KEY, run TEXT NOT NULL, services TEXT NOT NULL)',
  },
  {
    migration: '089_add_guest_services',
    table: 'unsettled_addresses',
    change:
      'DROP TABLE unsettled_addresses; CREATE TABLE unsettled_addresses (imp_id TEXT NOT NULL REFERENCES imps(id), service TEXT NOT NULL, attempt TEXT NOT NULL, former_port INTEGER, kind TEXT NOT NULL, may_have_sent INTEGER NOT NULL, PRIMARY KEY (imp_id, service))',
  },
  {
    migration: '089_add_guest_services',
    table: 'saved_services',
    change:
      'DROP TABLE saved_services; CREATE TABLE saved_services (imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE, run TEXT NOT NULL, services TEXT NOT NULL)',
  },
  {
    migration: '089_add_guest_services',
    table: 'unsettled_addresses',
    change:
      'DROP TABLE unsettled_addresses; CREATE TABLE unsettled_addresses (imp_id TEXT NOT NULL REFERENCES imps(id) ON DELETE CASCADE, service TEXT NOT NULL, attempt TEXT NOT NULL, former_port INTEGER, kind TEXT NOT NULL, may_have_sent INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (imp_id, service))',
  },
  {
    migration: '089_add_guest_services',
    table: 'saved_services',
    reason: 'invalid saved_services rows in the copy',
    change:
      "INSERT INTO imps(id, name) VALUES ('i1', 'fixture'); INSERT INTO saved_services VALUES ('i1', 'current-run', '[{}]')",
  },
  {
    migration: '089_add_guest_services',
    table: 'saved_services',
    reason: 'invalid saved_services rows in the copy',
    change: `
      INSERT INTO imps(id, name) VALUES ('i1', 'fixture');
      INSERT INTO saved_services VALUES ('i1', 'current-run',
        '[{"name":"web","state":"running","state":"bogus","pid":1,"restarts":0,
          "lastExit":null,"argv":["fixture"],"envKeys":[],"cwd":null,"user":null,
          "restart":"always","source":"api","root":false}]');
    `.trim(),
  },
  {
    migration: '089_add_guest_services',
    table: 'saved_services',
    reason: 'invalid saved_services rows in the copy',
    change: String.raw`
      INSERT INTO imps(id, name) VALUES ('i1', 'fixture');
      INSERT INTO saved_services VALUES ('i1', 'current-run',
        '[{"name":"web","state":"running","pid":1,"restarts":0,
          "lastExit":{"code":0,"\u0063ode":"bogus","signal":null},
          "argv":["fixture"],"envKeys":[],"cwd":null,"user":null,
          "restart":"always","source":"api","root":false}]');
    `.trim(),
  },
])(
  'it leaves the current database in place for a verified $migration copy after $change',
  (row) => {
    const ctx = setupTest();

    ctx.writePair('current');
    ctx.change(ctx.copy, `DELETE FROM kysely_migration WHERE name > '${row.migration}'`);
    ctx.change(ctx.copy, row.change);
    ctx.seal(ctx.dataPath, ctx.copy);
    ctx.writeJournal(ctx.current, "UPDATE marker SET text='live WAL'");

    const directory = join(ctx.dataPath, 'db');
    const liveFiles = ['', '-wal', '-shm'].map((suffix) => `${ctx.current}${suffix}`);

    const readLive = () =>
      liveFiles.map((file) => ({
        inode: statSync(file).ino,
        hash: createHash('sha256').update(readFileSync(file)).digest('hex'),
      }));

    const before = readLive();
    const entries = readdirSync(directory).toSorted();
    const reason = 'reason' in row ? row.reason : `invalid ${row.table} schema in the copy`;
    const result = ctx.run();

    expect({
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      liveFiles: readLive(),
      entries: readdirSync(directory).toSorted(),
      stderr: result.stderr.toString(),
    }).toStrictEqual({
      exitCode: 1,
      stdout: '',
      liveFiles: before,
      entries,
      stderr: expect.toInclude(reason),
    });
  },
);

test('it advances restored disk revisions and preserves the kept files and last successful backup', () => {
  const ctx = setupTest();

  ctx.writePair('current');

  ctx.change(
    ctx.copy,
    `CREATE TABLE file_holds (artifact_id TEXT REFERENCES artifacts(id), holder TEXT, label TEXT);
     INSERT INTO artifacts VALUES ('old-disk','backup','disk/old','ready','["disk"]',4,1,1,
       '{"backupDiskRevision":1}');
     INSERT INTO file_holds VALUES ('old-disk','backup:kept','seed');
     INSERT INTO backup_last_success VALUES (1,'old-snapshot',17);`,
  );

  ctx.change(
    ctx.current,
    `INSERT INTO imps(id,name) VALUES ('seed','maple');
     UPDATE imps SET disk_changed_at_ms=25 WHERE id='seed';`,
  );

  ctx.seal(ctx.dataPath, ctx.copy);

  const diskDir = join(ctx.dataPath, 'imps', 'seed');
  const liveDisk = join(diskDir, 'rootfs.ext4');

  mkdirSync(diskDir, { recursive: true });
  writeFileSync(liveDisk, 'new disk bytes');

  const source = readFileSync(ctx.copy);
  const result = ctx.run();

  using restored = new Database(ctx.current, { readonly: true });

  const kept = restored
    .query(`SELECT id, holder, label, json_extract(meta,'$.backupDiskRevision') AS kept_revision,
    revision, revision=json_extract(meta,'$.backupDiskRevision') AS reusable
    FROM file_holds JOIN artifacts ON id=artifact_id JOIN backup_disk_revisions ON imp_id=label`)
    .all();

  const artifacts = restored.query('SELECT id FROM artifacts ORDER BY id').all();

  const success = restored
    .query('SELECT snapshot_id, finished_at_ms FROM backup_last_success')
    .all();

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    kept,
    artifacts,
    success,
    copy: readFileSync(ctx.copy),
    liveDisk: readFileSync(liveDisk, 'utf8'),
  }).toStrictEqual({
    exitCode: 0,
    stderr: '',
    kept: [
      {
        id: 'old-disk',
        holder: 'backup:kept',
        label: 'seed',
        kept_revision: 1,
        revision: 2,
        reusable: 0,
      },
    ],
    artifacts: [{ id: 'old-disk' }],
    success: [{ snapshot_id: 'old-snapshot', finished_at_ms: 17 }],
    copy: source,
    liveDisk: 'new disk bytes',
  });
});

test('it preserves a staged imp across rollback to the registered 089 schema and back', async () => {
  const ctx = setupTest();

  ctx.writePair();

  rmSync(ctx.copy);
  rmSync(ctx.current);

  const db = await openPreClaimConversionDatabase(() => 0);

  onTestFinished(() => db.destroy());

  await seedLegacyStagedMove(db);

  db.sqlite.query('VACUUM INTO ?').run(ctx.copy);
  db.sqlite.query('VACUUM INTO ?').run(ctx.current);

  const upgraded = await openHostDatabase(new Database(ctx.current), () => 0);

  await upgraded.destroy();

  ctx.seal(ctx.dataPath, ctx.copy);

  const readState = () => {
    using stored = new Database(ctx.current, { readonly: true });

    return {
      imp: stored.query('SELECT move_state, claim_key FROM imps').all(),
      ticket: stored.query('SELECT id, imp_id, committed_at FROM move_tickets').all(),
      saved: stored.query('SELECT imp_id, run, services FROM saved_services').all(),
      unsettled: stored.query('SELECT imp_id, service, attempt FROM unsettled_addresses').all(),
      version: stored.query('SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1').get(),
    };
  };

  const converted = readState();
  const rollback = ctx.run();

  expect(rollback.stderr.toString()).toBe('');
  expect(rollback.exitCode).toBe(0);

  expect(readState()).toStrictEqual({
    imp: [{ move_state: 'receiving', claim_key: null }],
    ticket: [{ id: 'ticket', imp_id: 'staged', committed_at: null }],
    saved: [{ imp_id: 'staged', run: 'boot', services: '[]' }],
    unsettled: [{ imp_id: 'staged', service: 'web', attempt: 'attempt' }],
    version: { name: '089_add_guest_services' },
  });

  const directory = join(ctx.dataPath, 'db');
  const saved = readdirSync(directory).find((name) => name.startsWith('before-restore-'));

  invariant(saved !== undefined);

  const undo = ctx.run(join(directory, saved, 'imp.sqlite'));

  expect(undo.stderr.toString()).toBe('');
  expect(undo.exitCode).toBe(0);
  expect(readState()).toStrictEqual(converted);

  expect(converted).toMatchObject({
    imp: [{ move_state: 'receiving', claim_key: 'arriving/ticket' }],
    version: { name: '090_convert_move_and_builder_claims' },
  });
});

test.each([
  { core: 'copy', full: 'current' },
  { core: 'current', full: 'copy' },
] as const)('it rejects a core-only 090 $core on the full host restore path', async (side) => {
  const ctx = setupTest();

  ctx.writePair();

  rmSync(ctx.copy);
  rmSync(ctx.current);

  const previous = createUnmigratedDatabase();

  const common = Object.fromEntries(
    Object.entries(CORE_MIGRATIONS).filter(([name]) => name <= '086_add_image_file_metadata'),
  );

  await runMigrations(previous, common);

  previous.sqlite.query('VACUUM INTO ?').run(ctx.copy);
  previous.sqlite.query('VACUUM INTO ?').run(ctx.current);

  const core = await openHostDatabase(new Database(ctx[side.core]), () => 0, 'none');
  const full = await openHostDatabase(new Database(ctx[side.full]), () => 0);

  await core.destroy();
  await full.destroy();

  ctx.seal(ctx.dataPath, ctx.copy);

  const before = readFileSync(ctx.current);
  const result = ctx.run();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toInclude('restore-db: incomplete handover history');
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  expect(readFileSync(ctx.current)).toStrictEqual(before);

  expect(
    readdirSync(join(ctx.dataPath, 'db')).filter((name) => name.startsWith('before-restore-')),
  ).toStrictEqual([]);
});

test('it restores rows under the registered 089 schema when undoing a rollback to 088', async () => {
  const ctx = setupTest();

  const migrated = await openHostDatabase(new Database(':memory:'), () => 0);

  onTestFinished(() => migrated.destroy());

  const definitions = z
    .array(z.object({ sql: z.string() }))
    .parse(
      migrated.sqlite
        .query(
          "SELECT sql FROM sqlite_schema WHERE name IN ('saved_services', 'unsettled_addresses') ORDER BY name",
        )
        .all(),
    );

  const service = {
    name: 'web',
    state: 'running',
    pid: 123,
    restarts: 1,
    lastExit: { code: -1, signal: null },
    argv: ['fixture'],
    envKeys: ['MODE'],
    cwd: null,
    user: 'worker',
    restart: 'always',
    source: 'api',
    root: false,
  };

  const services = JSON.stringify([service, { ...service, name: 'jobs' }]);

  expect(definitions).toHaveLength(2);

  ctx.writePair('current');
  ctx.change(ctx.copy, 'DROP TABLE saved_services; DROP TABLE unsettled_addresses');
  ctx.change(ctx.copy, "DELETE FROM kysely_migration WHERE name = '089_add_guest_services'");
  ctx.change(ctx.current, 'DROP TABLE saved_services; DROP TABLE unsettled_addresses');
  ctx.change(ctx.current, definitions.map((definition) => definition.sql).join('; '));

  ctx.change(
    ctx.current,
    `
    INSERT INTO imps(id, name) VALUES ('i1', 'fixture');
    INSERT INTO saved_services VALUES ('i1', 'current-run', '${services}');
    INSERT INTO unsettled_addresses VALUES ('i1', 'web', 'fixture-attempt', 3000, 'add', 1);
  `,
  );

  ctx.seal(ctx.dataPath, ctx.copy);

  const rollback = ctx.run();

  {
    using predecessor = new Database(ctx.current, { readonly: true });

    expect({
      exitCode: rollback.exitCode,
      stderr: rollback.stderr.toString(),
      guestTables: predecessor
        .query(
          "SELECT name FROM sqlite_schema WHERE name IN ('saved_services', 'unsettled_addresses')",
        )
        .all(),
    }).toStrictEqual({ exitCode: 0, stderr: '', guestTables: [] });
  }

  const directory = join(ctx.dataPath, 'db');
  const saved = readdirSync(directory).find((name) => name.startsWith('before-restore-'));

  invariant(saved !== undefined);

  const result = ctx.run(join(directory, saved, 'imp.sqlite'));

  using restored = new Database(ctx.current, { readonly: true });

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    saved: restored.query('SELECT services FROM saved_services').get(),
    pending: restored.query('SELECT former_port, may_have_sent FROM unsettled_addresses').get(),
  }).toStrictEqual({
    exitCode: 0,
    stderr: '',
    saved: { services },
    pending: { former_port: 3000, may_have_sent: 1 },
  });
});

test('it refuses a migration 085 copy that would bring a handed-over imp back to 084', () => {
  const ctx = setupTest();

  ctx.writePair('current');
  ctx.change(ctx.copy, "DELETE FROM kysely_migration WHERE name > '085_add_artifact_arrivals'");
  ctx.seal(ctx.dataPath, ctx.copy);

  ctx.change(
    ctx.current,
    "DELETE FROM kysely_migration WHERE name > '084_label_file_holds'; INSERT INTO move_handovers VALUES('new','seed',7)",
  );

  const result = ctx.run();

  expect({
    exitCode: result.exitCode,
    calls: ctx.readCalls(),
    marker: ctx.readMarker(ctx.current),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    calls: 'systemctl stop imp-host\n',
    marker: 'current',
    stderr: expect.toInclude('maple (seed) was handed over after the copy'),
  });
});

test.each([false, true])(
  'it restores a verified copy onto migration 082 with the new marker in the copy (%s)',
  (current) => {
    const ctx = setupTest();

    ctx.writePair();

    const older = "INSERT INTO kysely_migration VALUES('081_retain_handovers','2026-01-02');";

    const next =
      "INSERT INTO kysely_migration VALUES('082_add_imp_disk_and_fault','2026-01-03'); INSERT INTO kysely_migration_durable VALUES('durable_004_add_final_step','2026-01-02');";

    ctx.change(ctx.current, older + next);

    const saved = current ? older + next : older;

    ctx.change(ctx.copy, saved);
    ctx.seal(ctx.dataPath, ctx.copy);

    const result = ctx.run();

    expect(result.exitCode).toBe(0);
    expect(ctx.readMarker(ctx.current)).toBe('copy');
  },
);

test.each([
  { side: 'current', name: '080_aaa' },
  { side: 'both', name: '080_aaa' },
  { side: 'current', name: 'durable_999_unreleased' },
  { side: 'copy', name: 'durable_999_unreleased' },
  { side: 'both', name: 'durable_002_alternate' },
  { side: 'copy', name: '080_extra' },
  { side: 'current', name: '081_extra' },
  { side: 'copy', name: '081_z' },
  { side: 'current', name: '082_add_imp_disk_and_fault_extra' },
  { side: 'copy', name: '083_future' },
  { side: 'current', name: '083_future' },
  { side: 'copy', name: '083_add_imp_claim_extra' },
  { side: 'current', name: '083_add_imp_claim_extra' },
  { side: 'both', name: '084_future' },
  { side: 'both', name: '084_label_file_holds_extra' },
  { side: 'current', name: '085_future' },
  { side: 'both', name: '085_add_artifact_arrivals_extra' },
  { side: 'both', name: '089_add_guest_services_extra' },
  { side: 'both', name: '086_add_image_file_metadata_extra' },
] as const)('it refuses an unrecognized migration $name in $side', (row) => {
  const ctx = setupTest();

  ctx.writePair('current');

  const table = row.name.startsWith('durable_') ? 'kysely_migration_durable' : 'kysely_migration';
  const sql = `INSERT INTO ${table} VALUES('${row.name}','2026-01-04')`;

  if (row.side !== 'copy') {
    ctx.change(ctx.current, sql);
  }

  if (row.side !== 'current') {
    ctx.change(ctx.copy, sql);
  }

  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readMarker(ctx.current)).toBe('current');
});

test.each(['current', 'copy'] as const)(
  'it refuses migration 082 without the handover migration in the %s database',
  (side) => {
    const ctx = setupTest();

    ctx.writePair();

    const next = "INSERT INTO kysely_migration VALUES('082_add_imp_disk_and_fault','2026-01-03');";

    ctx.change(ctx.current, next);
    ctx.change(ctx.copy, next);

    const other = side === 'copy' ? ctx.current : ctx.copy;

    ctx.change(other, "INSERT INTO kysely_migration VALUES('081_retain_handovers','2026-01-02')");
    ctx.seal(ctx.dataPath, ctx.copy);

    const result = ctx.run();

    expect(result.exitCode).toBe(1);
    expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
    expect(result.stderr.toString()).toInclude('incomplete handover history');
    expect(ctx.readMarker(ctx.current)).toBe('current');
  },
);

test('it leaves the older database in place when the copy alone has migration 082', () => {
  const ctx = setupTest();

  ctx.writePair();

  const earlier = "INSERT INTO kysely_migration VALUES('081_retain_handovers','2026-01-02');";

  ctx.change(ctx.current, earlier);

  ctx.change(
    ctx.copy,
    `${earlier}INSERT INTO kysely_migration VALUES('082_add_imp_disk_and_fault','2026-01-03')`,
  );

  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readMarker(ctx.current)).toBe('current');
});

test.each([
  { last: '081', copied: "('081_retain_handovers','2026-01-02')" },
  {
    last: '082',
    copied: "('081_retain_handovers','2026-01-02'),('082_add_imp_disk_and_fault','2026-01-03')",
  },
  {
    last: '083',
    copied:
      "('081_retain_handovers','2026-01-02'),('082_add_imp_disk_and_fault','2026-01-03'),('083_add_imp_claim','2026-01-04')",
  },
])('it restores a verified copy that ends at migration $last onto migration 083', (row) => {
  const ctx = setupTest();

  ctx.writePair();

  ctx.change(
    ctx.current,
    `INSERT INTO kysely_migration VALUES ('081_retain_handovers','2026-01-02'),
      ('082_add_imp_disk_and_fault','2026-01-03'),('083_add_imp_claim','2026-01-04')`,
  );

  ctx.change(ctx.copy, `INSERT INTO kysely_migration VALUES ${row.copied}`);
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readMarker(ctx.current)).toBe('copy');
});

test.each([
  {
    reason: 'the current database has migration 084 without 083',
    side: 'current',
    missing: '083_add_imp_claim',
  },
  {
    reason: 'the copy has migration 084 without 083',
    side: 'copy',
    missing: '083_add_imp_claim',
  },
  {
    reason: 'the copy alone has migration 084',
    side: 'current',
    missing: '084_label_file_holds',
  },
] as const)('it leaves the current database in place when $reason', (row) => {
  const ctx = setupTest();

  ctx.writePair('current');
  ctx.change(ctx.current, "DELETE FROM kysely_migration WHERE name > '084_label_file_holds'");
  ctx.change(ctx.copy, "DELETE FROM kysely_migration WHERE name > '084_label_file_holds'");
  ctx.change(ctx[row.side], `DELETE FROM kysely_migration WHERE name='${row.missing}'`);
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readMarker(ctx.current)).toBe('current');
});

test.each([
  {
    reason: 'the current database has migration 085 without 084',
    side: 'current',
    missing: '084_label_file_holds',
  },
  {
    reason: 'the copy has migration 085 without 084',
    side: 'copy',
    missing: '084_label_file_holds',
  },
  {
    reason: 'the current database has migration 086 without 085',
    side: 'current',
    missing: '085_add_artifact_arrivals',
  },
  {
    reason: 'the copy has migration 086 without 085',
    side: 'copy',
    missing: '085_add_artifact_arrivals',
  },
  {
    reason: 'the current database has migration 087 without 086',
    side: 'current',
    missing: '086_add_image_file_metadata',
  },
  {
    reason: 'the copy has migration 087 without 086',
    side: 'copy',
    missing: '086_add_image_file_metadata',
  },
  {
    reason: 'the current database has migration 088 without 087',
    side: 'current',
    missing: '087_add_session_storage',
  },
  {
    reason: 'the copy has migration 088 without 087',
    side: 'copy',
    missing: '087_add_session_storage',
  },
  {
    reason: 'the current database has migration 089 without 088',
    side: 'current',
    missing: '088_add_backup_and_watchdog_files',
  },
  {
    reason: 'the copy has migration 089 without 088',
    side: 'copy',
    missing: '088_add_backup_and_watchdog_files',
  },
  {
    reason: 'the current database has migration 090 without 089',
    side: 'current',
    missing: '089_add_guest_services',
  },
  {
    reason: 'the copy has migration 090 without 089',
    side: 'copy',
    missing: '089_add_guest_services',
  },
] as const)('it leaves the current database in place when $reason', (row) => {
  const ctx = setupTest();

  ctx.writePair('converted');
  ctx.change(ctx[row.side], `DELETE FROM kysely_migration WHERE name='${row.missing}'`);
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readMarker(ctx.current)).toBe('current');
});

test.each([
  {
    reason: 'the current database has migration 083 without 082',
    current: "('081_retain_handovers','2026-01-02'),('083_add_imp_claim','2026-01-04')",
    copied: "('081_retain_handovers','2026-01-02')",
  },
  {
    reason: 'the copy has migration 083 without 082',
    current:
      "('081_retain_handovers','2026-01-02'),('082_add_imp_disk_and_fault','2026-01-03'),('083_add_imp_claim','2026-01-04')",
    copied: "('081_retain_handovers','2026-01-02'),('083_add_imp_claim','2026-01-04')",
  },
  {
    reason: 'the copy alone has migration 083',
    current: "('081_retain_handovers','2026-01-02'),('082_add_imp_disk_and_fault','2026-01-03')",
    copied:
      "('081_retain_handovers','2026-01-02'),('082_add_imp_disk_and_fault','2026-01-03'),('083_add_imp_claim','2026-01-04')",
  },
])('it leaves the current database in place when $reason', (row) => {
  const ctx = setupTest();

  ctx.writePair();
  ctx.change(ctx.current, `INSERT INTO kysely_migration VALUES ${row.current}`);
  ctx.change(ctx.copy, `INSERT INTO kysely_migration VALUES ${row.copied}`);
  ctx.seal(ctx.dataPath, ctx.copy);

  const result = ctx.run();

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).toBe('systemctl stop imp-host\n');
  expect(result.stderr.toString()).toInclude('incomplete handover history');
  expect(ctx.readMarker(ctx.current)).toBe('current');
});
