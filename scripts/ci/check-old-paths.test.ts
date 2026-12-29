import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitFreeEnv } from '@impz/e2e-harness/create-git-free-env';
import { $ } from 'bun';

async function setupTest() {
  const checkout = mkdtempSync(join(tmpdir(), 'imp-old-paths-'));

  onTestFinished(() => {
    rmSync(checkout, { recursive: true, force: true });
  });

  const env = { ...createGitFreeEnv(process.env), HOME: checkout };
  const script = join(import.meta.dir, 'check-old-paths.ts');
  const daemon = join(checkout, 'services/daemon/src');

  const writePolicy = (
    oldPaths: Record<string, number>,
    completedStep: number,
    retiredPaths: string[] = [],
  ): void => {
    writeFileSync(
      join(checkout, '.oxlintrc.json'),
      JSON.stringify({ settings: { impd: { oldPaths, completedStep, retiredPaths } } }),
    );
  };

  const writeExports = (entries: Record<string, string>): void => {
    writeFileSync(join(daemon, '../package.json'), JSON.stringify({ exports: entries }));
  };

  const runCheck = async () => {
    const result = await $`bun ${script}`.cwd(checkout).env(env).nothrow().quiet();

    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  };

  mkdirSync(join(daemon, 'imps'), { recursive: true });
  mkdirSync(join(daemon, 'core'));
  writeExports({ './host/imps/state': './src/imps/state.ts', './legacy/*': './src/imps/*.ts' });
  writePolicy({ 'imps/': 17 }, 1);
  writeFileSync(join(daemon, 'imps/state.ts'), 'export type State = string;');
  writeFileSync(join(daemon, 'main.ts'), "export type { State } from './imps/state';");

  await $`git init -q -b main ${checkout}`.env(env).quiet();

  const commitChanges = async () => {
    await $`git -C ${checkout} add .`.env(env).quiet();

    await $`git -C ${checkout} -c user.name=seed -c user.email=seed@example.test commit -qm seed`
      .env(env)
      .quiet();
  };

  await commitChanges();

  return { daemon, writePolicy, writeExports, commitChanges, runCheck };
}

test.each([
  "import type { State } from '../imps/state';",
  "export * from '../imps/state.ts';",
  "export type State = import('../imps/state').State;",
  "await import('../imps/state');",
  "require('../imps/state');",
  "import '@impz/daemon/legacy/state';",
  "import.meta.require('../imps/state');",
  "import '@impz/daemon/host/imps/state';",
])('it rejects a new use of an old path in %s', async (source) => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/core/read.ts: move services/daemon/src/imps/state.ts before importing it.\n',
  });
});

test('it lets an existing caller keep an old import and add a new one from the core', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'core/read.ts'), 'export const read = 1;');

  writeFileSync(
    join(ctx.daemon, 'main.ts'),
    "export type { State } from './imps/state'; export * from './core/read';",
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test.each(['extra.ts', 'setup.sh'])('it rejects %s in an old folder', async (name) => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'imps', name), 'export {};');

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: `services/daemon/src/imps/${name}: put new code outside the old folders.\n`,
  });
});

test.each([
  {
    paths: { 'imps/': 17, 'main.ts': 17 },
    step: 1,
    message: 'Do not add or postpone the old path main.ts.',
  },
  {
    paths: { 'imps/': 18 },
    step: 1,
    message: 'Do not add or postpone the old path imps/.',
  },
  {
    paths: {},
    step: 1,
    message: 'Delete the files under imps/ before removing its row.',
  },
  {
    paths: { 'imps/': 17 },
    step: 17,
    message: 'Remove the old path imps/ by the end of step 17.',
  },
])('it refuses a policy change with the message "$message"', async (row) => {
  const ctx = await setupTest();

  ctx.writePolicy(row.paths, row.step);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 1, stderr: `${row.message}\n` });
});

test('it accepts the removal of the last old file and its row together', async () => {
  const ctx = await setupTest();

  rmSync(join(ctx.daemon, 'imps/state.ts'));
  writeFileSync(join(ctx.daemon, 'main.ts'), 'export {};');

  ctx.writeExports({});
  ctx.writePolicy({}, 17, ['imps/']);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test.each([
  "export * from './imps/state';",
  "import './imps/state'; export type { State } from './imps/state';",
])('it rejects a runtime dependency from a type-only caller in %s', async (source) => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'main.ts'), source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/main.ts: move services/daemon/src/imps/state.ts before importing it.\n',
  });
});

test('it keeps the folder on the list while a script remains', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'imps/start.sh'), 'exit 0');

  await ctx.commitChanges();

  rmSync(join(ctx.daemon, 'imps/state.ts'));
  writeFileSync(join(ctx.daemon, 'main.ts'), 'export {};');

  ctx.writeExports({});
  ctx.writePolicy({}, 17, ['imps/']);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: 'Delete the files under imps/ before removing its row.\n',
  });
});

test('it rejects a file restored after a previous change retired its folder', async () => {
  const ctx = await setupTest();

  rmSync(join(ctx.daemon, 'imps/state.ts'));
  writeFileSync(join(ctx.daemon, 'main.ts'), 'export {};');

  ctx.writeExports({});
  ctx.writePolicy({}, 17, ['imps/']);

  await ctx.commitChanges();

  writeFileSync(join(ctx.daemon, 'imps/state.ts'), 'export {};');

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: 'services/daemon/src/imps/state.ts: put new code outside the old folders.\n',
  });
});

test('it refuses to forget a deleted path', async () => {
  const ctx = await setupTest();

  rmSync(join(ctx.daemon, 'imps/state.ts'));
  writeFileSync(join(ctx.daemon, 'main.ts'), 'export {};');

  ctx.writeExports({});
  ctx.writePolicy({}, 17);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: 'Keep imps/ in retiredPaths.\n',
  });
});

test.each(['./state', './*'])(
  'it rejects a new package export %s for an old module',
  async (name) => {
    const ctx = await setupTest();

    ctx.writeExports({ [name]: `./src/imps/${name.slice(2)}.ts` });

    const result = await ctx.runCheck();

    expect(result).toStrictEqual({
      exitCode: 1,
      stderr:
        'services/daemon/package.json: move services/daemon/src/imps/state.ts before exporting it as @impz/daemon/state.\n',
    });
  },
);

test.each(['disk_bytes', 'disk_grow_pending', 'disk_changed_at_ms'])(
  'it rejects an imp disk update of %s outside the core writer',
  async (column) => {
    const ctx = await setupTest();

    writeFileSync(
      join(ctx.daemon, 'core/read.ts'),
      `await db.updateTable('imps').set({ ${column}: 1 }).execute();`,
    );

    const result = await ctx.runCheck();

    expect(result).toStrictEqual({
      exitCode: 1,
      stderr: 'services/daemon/src/core/read.ts: write imp disk status through writeImpFact.\n',
    });
  },
);

test.each([
  "await db.updateTable('imps').where('id', '=', id).set(() => ({ disk_bytes: 1 })).execute();",
  'await sql`UPDATE imps SET error = NULL, disk_grow_pending = 1`.execute(db);',
  "const values = { disk_bytes: 1 }; await db.updateTable('imps').set(values).execute();",
  "const query = db.updateTable('imps').where('id', '=', id); await query.set({ disk_grow_pending: 1 }).execute();",
  'await sql`UPDATE main.imps SET disk_changed_at_ms = 1`.execute(db);',
  'await sql`UPDATE "main"."imps" SET "disk_bytes" = 1`.execute(db);',
  "await sql`UPDATE main.imps SET error = 'missing state from boot', disk_bytes = 1`.execute(db);",
  "const values = {}; values.disk_changed_at_ms = 1; await db.updateTable('imps').set(values).execute();",
  "await db.updateTable('imps').set(flag ? { disk_bytes: 1 } : { error: null }).execute();",
  "await db.updateTable('imps').set(flag ? { error: null } : { disk_bytes: 1 }).execute();",
  'await sql`UPDATE imps SET error = (SELECT max(error) FROM imps), disk_bytes = 1`.execute(db);',
  'await sql`UPDATE main.imps AS imp SET (error, disk_bytes) = (NULL, 1)`.execute(db);',
  "let values = { disk_bytes: 1 }; if (flag) values = { error: null }; await db.updateTable('imps').set(values).execute();",
])('it also rejects imp disk status in %s', async (source) => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: 'services/daemon/src/core/read.ts: write imp disk status through writeImpFact.\n',
  });
});

test.each([
  "await db.updateTable('imps').set((eb) => ({ error: eb.ref('disk_bytes') })).execute();",
  'await sql`UPDATE main.imps SET error = disk_bytes WHERE disk_changed_at_ms = 1`.execute(db);',
  "const values = { disk_bytes: 1 }; { const values = { error: null }; await db.updateTable('imps').set(values).execute(); }",
  'await sql`UPDATE imps SET error = json_array(0, disk_bytes = 1)`.execute(db);',
  'await sql`UPDATE imps SET error = disk_bytes = 1`.execute(db);',
  "let values = { disk_bytes: 1 }; values = { error: null }; await db.updateTable('imps').set(values).execute();",
])('it permits updates that leave disk status alone in %s', async (source) => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.daemon, 'core/read.ts'), source);

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test('it rejects direct writes in test helpers', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.daemon, 'test-utils'));

  writeFileSync(
    join(ctx.daemon, 'test-utils/seed-disk.ts'),
    "await db.updateTable('imps').set({ disk_bytes: 1 }).execute();",
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr:
      'services/daemon/src/test-utils/seed-disk.ts: write imp disk status through writeImpFact.\n',
  });
});

test('it permits imp disk updates in the writer and migrations and initial values on insert', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.daemon, 'core/state'));
  mkdirSync(join(ctx.daemon, 'platform/db/migrations'), { recursive: true });

  writeFileSync(
    join(ctx.daemon, 'core/state/write-imp-fact.ts'),
    "await db.updateTable('imps').set({ disk_bytes: 1 }).execute();",
  );

  writeFileSync(
    join(ctx.daemon, 'platform/db/migrations/migration-old.ts'),
    'await sql`UPDATE imps SET disk_changed_at_ms = 1`.execute(db);',
  );

  writeFileSync(
    join(ctx.daemon, 'core/create.ts'),
    "await db.insertInto('imps').values({ disk_bytes: 1, disk_grow_pending: 0, disk_changed_at_ms: 1 }).execute();\n" +
      "await db.updateTable('move_tickets').set({ disk_bytes: 1 }).execute();",
  );

  const result = await ctx.runCheck();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});
