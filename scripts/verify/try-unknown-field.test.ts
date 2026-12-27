import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_TOKEN, startTestImpd } from '@impz/testing';
import { createCLIHome } from './create-cli-home.ts';
import { tryUnknownField } from './try-unknown-field.ts';

async function setupTest() {
  const root = await mkdtemp(join(tmpdir(), 'verify-unknown-field-'));

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  const home = await createCLIHome(root, impd.url, TEST_TOKEN);

  return { impd, endpoints: { ...home, web: impd.url, mcp: impd.url } };
}

test('it reports the extra field that impd names in its validation issue', async () => {
  const ctx = await setupTest();
  const result = await tryUnknownField(ctx.endpoints);

  expect(result).toStrictEqual({ refused: 'BAD_REQUEST', keys: ['scopes'] });
});

test('it keeps structured keys without a path or message', async () => {
  const ctx = await setupTest();

  ctx.impd.fail('imps/get', {
    code: 'BAD_REQUEST',
    status: 400,
    data: { issues: [{ keys: ['scopes'] }] },
  });

  const result = await tryUnknownField(ctx.endpoints);

  expect(result).toStrictEqual({ refused: 'BAD_REQUEST', keys: ['scopes'] });
});

test('it ignores unrelated, nested and partial validation messages', async () => {
  const ctx = await setupTest();

  ctx.impd.fail('imps/get', {
    code: 'BAD_REQUEST',
    status: 400,
    data: {
      issues: [
        { path: [], message: 'Unrecognized key: "source"' },
        { path: ['policy'], keys: ['scopes'] },
        { path: ['policy'], message: 'Unrecognized key: "scopes"' },
        { path: [], message: 'Unrecognized key: "scopes" in an earlier call' },
      ],
    },
  });

  const result = await tryUnknownField(ctx.endpoints);

  expect(result).toStrictEqual({ refused: 'BAD_REQUEST', keys: [] });
});

test('it ignores the same message on a different refusal', async () => {
  const ctx = await setupTest();

  ctx.impd.fail('imps/get', {
    code: 'FORBIDDEN',
    status: 403,
    data: { issues: [{ path: [], message: 'Unrecognized key: "scopes"' }] },
  });

  const result = await tryUnknownField(ctx.endpoints);

  expect(result).toStrictEqual({ refused: 'FORBIDDEN', keys: [] });
});

test('it ignores a validation issue when the HTTP status contradicts BAD_REQUEST', async () => {
  const ctx = await setupTest();

  ctx.impd.fail('imps/get', {
    code: 'BAD_REQUEST',
    status: 503,
    data: { issues: [{ path: [], message: 'Unrecognized key: "scopes"' }] },
  });

  const result = await tryUnknownField(ctx.endpoints);

  expect(result).toStrictEqual({ refused: 'BAD_REQUEST', keys: [] });
});
