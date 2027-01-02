import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitFreeEnv } from '@impz/e2e-harness/create-git-free-env';
import { $ } from 'bun';

function setupTest() {
  const checkout = mkdtempSync(join(tmpdir(), 'imp-writes-'));

  onTestFinished(() => {
    rmSync(checkout, { recursive: true, force: true });
  });

  const env = { ...createGitFreeEnv(process.env), HOME: checkout };
  const script = join(import.meta.dir, 'check-imp-writes.ts');
  const daemon = join(checkout, 'services/daemon/src');

  const runCheck = async () => {
    const result = await $`bun ${script}`.cwd(checkout).env(env).nothrow().quiet();

    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  };

  const checkDiskUpdateTypes = async (source: string) => {
    const root = join(import.meta.dir, '../..');
    const module = '@impz/daemon/host/platform/db/open-database';
    const modulePath = fileURLToPath(import.meta.resolve(module));
    const config = join(checkout, 'tsconfig.json');

    writeFileSync(
      config,
      JSON.stringify({
        extends: join(root, 'tsconfig.json'),
        compilerOptions: {
          rootDir: '/',
          paths: { [module]: [modulePath] },
          types: ['bun'],
          typeRoots: [join(root, 'node_modules/@types')],
        },
        include: ['disk-updates.ts'],
      }),
    );

    writeFileSync(
      join(checkout, 'disk-updates.ts'),
      `import type { ImpQueries } from '${module}';\ndeclare const db: ImpQueries;\n${source}`,
    );

    const tsrs = join(root, 'node_modules/.bin/tsrs');

    const result = await $`${tsrs} --fast -p ${config} --noEmit`.env(env).nothrow().quiet();

    return {
      exitCode: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
    };
  };

  const createCheckout = async () => {
    mkdirSync(join(daemon, 'core'), { recursive: true });

    await $`git init -q -b main ${checkout}`.env(env).quiet();

    return { daemon, runCheck, checkDiskUpdateTypes };
  };

  return { createCheckout, checkDiskUpdateTypes };
}

test('it rejects a service port write planted in a second feature', async () => {
  const source = 'await deps.writeImp(trx, imp, { servicePorts: { web: 4000 } });';

  const ctx = await setupTest().createCheckout();

  const feature = join(ctx.daemon, 'features', 'leases');

  mkdirSync(feature, { recursive: true });
  writeFileSync(join(feature, 'planted.ts'), source);

  const checked = await ctx.runCheck();

  expect(checked).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/features/leases/planted.ts: change service ports through the guest-services owner.\n',
  });
});

test('it rejects a literal SQL disk update of disk_bytes outside the core writer', async () => {
  const ctx = await setupTest().createCheckout();

  writeFileSync(
    join(ctx.daemon, 'core/read.ts'),
    `await sql\`UPDATE imps SET disk_bytes = 1\`.execute(db);`,
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/core/read.ts: write imp disk status through writeImpFact. For other Kysely updates, pass a fresh object with only allowed keys.\n',
  });
});

test('it permits a disk status read in an update to another column', async () => {
  const source =
    'await sql`UPDATE main.imps SET error = disk_bytes WHERE disk_changed_at_ms = 1`.execute(db);';

  const ctx = await setupTest().createCheckout();

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test('it rejects direct writes in test helpers', async () => {
  const ctx = await setupTest().createCheckout();

  mkdirSync(join(ctx.daemon, 'test-utils'));

  writeFileSync(
    join(ctx.daemon, 'test-utils/seed-disk.ts'),
    'await sql`UPDATE imps SET disk_bytes = 1`.execute(db);',
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/test-utils/seed-disk.ts: write imp disk status through writeImpFact. For other Kysely updates, pass a fresh object with only allowed keys.\n',
  });
});

test.each([
  { scope: 'local declarations', origin: 'const', alias: 'const' },
  { scope: 'an exported object', origin: 'export const', alias: 'const' },
  { scope: 'an exported alias', origin: 'const', alias: 'export const' },
])('it rejects a disk field hidden by a const alias with $scope', async (row) => {
  const ctx = await setupTest().createCheckout();

  const source = `${row.origin} mixed = { error: null, disk_bytes: 1 };
    ${row.alias} errorOnly: { error: null } = mixed;
    await db.updateTable('imps').set(errorOnly).execute();`;

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();
  const types = await ctx.checkDiskUpdateTypes(source);

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/core/read.ts: write imp disk status through writeImpFact. For other Kysely updates, pass a fresh object with only allowed keys.\n',
  });

  expect(types).toStrictEqual({ exitCode: 0, output: '' });
});

test('it directs a const alias with a deleted disk field to use a fresh update object', async () => {
  const ctx = await setupTest().createCheckout();

  const source = `const mixed: { error: null; disk_bytes?: number } = { error: null, disk_bytes: 1 };
    const errorOnly: { error: null } = mixed;
    delete mixed.disk_bytes;
    await db.updateTable('imps').set(errorOnly).execute();`;

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();
  const types = await ctx.checkDiskUpdateTypes(source);

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/core/read.ts: write imp disk status through writeImpFact. For other Kysely updates, pass a fresh object with only allowed keys.\n',
  });

  expect(types).toStrictEqual({ exitCode: 0, output: '' });
});

test('it allows a fresh update object that copies only a non-disk field', async () => {
  const ctx = await setupTest().createCheckout();

  const source = `const mixed: { error: null; disk_bytes?: number } = { error: null, disk_bytes: 1 };
    const errorOnly: { error: null } = mixed;
    export { errorOnly };
    delete mixed.disk_bytes;
    await db.updateTable('imps').set({ error: errorOnly.error }).execute();`;

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test('it rejects disk assignments through aliases and branches with the database update types', async () => {
  const ctx = setupTest();

  const result = await ctx.checkDiskUpdateTypes(`
    export async function diskWrites(flag: boolean) {
      const query = db.updateTable('imps');
      const values = { disk_grow_pending: 1, error: null };
      // @ts-expect-error A named update object cannot include a protected column.
      await query.set(values).execute();
      // @ts-expect-error A callback cannot write the disk stamp.
      await query.set(() => ({ disk_changed_at_ms: 1, error: null })).execute();
      // @ts-expect-error The disk column is unavailable in either branch.
      await query.set(flag ? { disk_bytes: 1 } : { error: null }).execute();
      // @ts-expect-error A string column overload cannot write the disk size either.
      await query.set('disk_bytes', 1).execute();
    }

    export async function aliasedDiskWrite(flag: boolean) {
      let values: { disk_bytes?: number } = {};
      const alias = values;
      if (flag) values = {};
      values.disk_bytes = 1;
      // @ts-expect-error An aliased disk assignment must go through the fact writer.
      await db.updateTable('imps').set(alias).execute();
    }
  `);

  expect(result).toStrictEqual({ exitCode: 0, output: '' });
});

test('it allows disk reads and updates to other columns with the database update types', async () => {
  const ctx = setupTest();

  const result = await ctx.checkDiskUpdateTypes(`
    export async function errorUpdate(flag: boolean) {
      let values: { error: null } | { disk_bytes: number } = { error: null };
      if (flag) {
        values = { disk_bytes: 1 };
        return;
      }
      await db.updateTable('imps').set(values).execute();
    }

    export async function reassignBeforeUpdating() {
      let values: { disk_bytes: number } | { error: null } = { disk_bytes: 1 };
      values = { error: null };
      await db.updateTable('imps').set(values).execute();
    }

    await db.updateTable('imps').set((eb) => ({ error: eb.cast<string>('disk_bytes', 'text') })).execute();
  `);

  expect(result).toStrictEqual({ exitCode: 0, output: '' });
});

test('it permits imp disk updates in the writer and migrations and initial values on insert', async () => {
  const ctx = await setupTest().createCheckout();

  mkdirSync(join(ctx.daemon, 'core/state'));
  mkdirSync(join(ctx.daemon, 'core/rows'));
  mkdirSync(join(ctx.daemon, 'platform/db/migrations'), { recursive: true });

  writeFileSync(
    join(ctx.daemon, 'core/state/write-imp-fact.ts'),
    'await sql`UPDATE imps SET disk_bytes = 1`.execute(db);',
  );

  writeFileSync(
    join(ctx.daemon, 'platform/db/migrations/migration-old.ts'),
    'await sql`UPDATE imps SET disk_changed_at_ms = 1`.execute(db);',
  );

  writeFileSync(
    join(ctx.daemon, 'core/rows/list-imps.ts'),
    'await sql`INSERT INTO imps (disk_bytes, disk_grow_pending, disk_changed_at_ms) VALUES (1, 0, 1)`.execute(db);\n' +
      'await sql`UPDATE parcels SET disk_bytes = 1`.execute(db);',
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test.each([
  { file: 'core/copy.ts', source: "db.insertInto('imps').values(row).execute();" },
  {
    file: 'core/rows/list-imps.ts',
    source: "trx.insertInto('imps').values(row);\ntrx.insertInto('imps').values(other);",
  },
])('it refuses a second insert into imps: $source in $file', async (row) => {
  const ctx = await setupTest().createCheckout();

  mkdirSync(join(ctx.daemon, 'core/rows'), { recursive: true });
  writeFileSync(join(ctx.daemon, row.file), row.source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: `services/daemon/src/${row.file}: make an imp through the one create, which holds the one insert.\n`,
  });
});

test('it permits the one insert into imps, a comment about it, and an insert into another table', async () => {
  const ctx = await setupTest().createCheckout();

  mkdirSync(join(ctx.daemon, 'core/rows'), { recursive: true });

  writeFileSync(
    join(ctx.daemon, 'core/rows/list-imps.ts'),
    "// the one insert into imps\ntrx.insertInto('imps').values(row);\ntrx.insertInto('imps_seen').values(row);\ntrx.run('REPLACE INTO \"imps-seen\" VALUES (1)');",
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});
