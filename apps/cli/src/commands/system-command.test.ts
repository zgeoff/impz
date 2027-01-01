import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { faker } from '@faker-js/faker';
import packageJson from '@impz/daemon/package.json' with { type: 'json' };
import { MIGRATIONS, startStubImpdRelease } from '@impz/daemon/test-utils';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import * as z from 'zod';
import { readJsonOutput } from '../test-utils/read-json-output';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  return {
    stack,
    rootToken,
    dataDir: harness.dataDir,
    sendRequest: (request: Request) => harness.impd.api.app.handle(request),
    url: harness.url,
  };
}

test('it makes no database copy on an impd from before databaseCopy (0.30.0)', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['databaseCopy'],
  });

  const result = await runCLIInProcess({
    args: ['system', 'copy-database', 'before-upgrade'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"MISSING_FEATURE","message":"this impd is older than 0.30.0 and would not know the call; nothing was changed. Upgrade impd, or use an older imp CLI"}}\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it prints the database copy’s fields in the order a restore script reads them', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['system', 'copy-database', 'before-upgrade'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    path: join(ctx.dataDir, 'db-copies', 'before-upgrade.sqlite'),
    sizeBytes: expect.any(Number),
    lastMigration: Object.keys(MIGRATIONS).toSorted().at(-1),
    impVersion: packageJson.version,
    createdAt: expect.any(String),
    integrity: 'ok',
  });

  const fields = z.record(z.string(), z.unknown()).parse(printed);

  expect(Object.keys(fields)).toStrictEqual([
    'path',
    'sizeBytes',
    'lastMigration',
    'impVersion',
    'createdAt',
    'integrity',
  ]);
});

test('it prints the database copy’s JSON in the shape of the committed schema', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['system', 'copy-database', 'before-upgrade'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.code).toBe(0);

  expect(readJsonOutput('system copy-database', result.stdout).data).toStrictEqual(
    JSON.parse(result.stdout),
  );
});

test('it refuses --secret-files without --orphans before it deletes anything', async () => {
  const result = await runCLIInProcess({
    args: ['system', 'gc', '--secret-files', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --secret-files goes with --orphans\n',
    code: 2,
  });
});

test('it prints what a clean-up removed, names the cleaner that failed, and exits 1', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const report = {
    dryRun: false,
    dropped: [{ kind: 'secrets', id: 'kept-aside' }],
    kept: [],
    failed: [{ name: 'files', error: 'the pool is gone' }],
  };

  const impd = startStubImpdRelease(stack, () =>
    Promise.resolve(
      Response.json({
        json: { operationID: 'op-1', state: 'succeeded', result: report, error: null },
      }),
    ),
  );

  const result = await runCLIInProcess({
    args: ['system', 'gc', '--orphans', '--secret-files'],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'imp-token' },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout: printed }).toStrictEqual({
    stdout: report,
    stderr:
      'impz: the files were not cleaned up: the pool is gone\n' +
      '{"error":{"kind":"refused","code":"CLEAN_UP_INCOMPLETE","message":"some of the clean-up failed; fix the causes above, then run it again"}}\n',
    code: 1,
  });
});

test('it cleans up on impd, and prints the report', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['system', 'gc', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: 'nothing to remove\n', stderr: '', code: 0 });
});

test('it prints where the database copy is, its schema and its integrity with --human', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['system', 'copy-database', 'before-upgrade', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.stdout.split('\n')).toStrictEqual([
    join(ctx.dataDir, 'db-copies', 'before-upgrade.sqlite'),
    expect.stringMatching(/^\d+ bytes, schema at migration \S+, from impd \S+$/v),
    'integrity: ok',
    '',
  ]);
});
