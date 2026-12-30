import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHostDatabase } from '@impz/daemon/host/impd/open-host-database';
import { REPO_ROOT, runCommand } from './instance';
import { buildTemplateScript } from './read-shape-template-keys';
import { buildSleepKeyScript } from './read-sleep-memory-path';
import { buildImpdScript } from './run-impd-script';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-script-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const databasePath = join(directory, 'imp.sqlite');

  const db = await openHostDatabase(new Database(databasePath), Date.now);

  await db.destroy();

  const run = (body: string) => {
    const script = buildImpdScript(body, {
      sourceRoot: join(REPO_ROOT, 'services', 'daemon', 'src'),
      databasePath,
    });

    return runCommand(['bun', '-e', script]);
  };

  return { run };
}

test('#buildImpdScript lists no boot template in a database that has none', async () => {
  const ctx = await setupTest();
  const result = await ctx.run(buildTemplateScript(304, 'read'));

  expect(result).toStrictEqual({ exitCode: 0, stdout: '\n', stderr: '' });
});

test('#buildImpdScript removes no tag from a database that has no boot template', async () => {
  const ctx = await setupTest();
  const result = await ctx.run(buildTemplateScript(304, 'remove'));

  expect(result).toStrictEqual({ exitCode: 0, stdout: '\n', stderr: '' });
});

test('#buildImpdScript finds no sleep memory for an imp that never slept', async () => {
  const ctx = await setupTest();
  const result = await ctx.run(buildSleepKeyScript('imp-a'));

  expect(result).toStrictEqual({ exitCode: 0, stdout: '\n', stderr: '' });
});
