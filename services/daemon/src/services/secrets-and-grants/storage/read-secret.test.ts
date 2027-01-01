import { expect, test } from 'bun:test';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedUnparsableSecretRules } from '../../../test-utils/platform/seed-unparsable-secret-rules';
import { readSecret, readSecretGeneration } from './read-secret';

test('#readSecretGeneration reads the generation of a secret whose rules are malformed', async () => {
  const ctx = await createTestDatabase();

  const secret = await seedSecret(ctx, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.a1',
  });

  await seedUnparsableSecretRules(ctx, 'gh');

  const storage = await openStandaloneSecretTables(ctx.db);
  const generation = await readSecretGeneration(storage, 'gh');

  expect(generation).toBe(secret.generation);
});

test('#readSecret reads the clientId that a row holds as the clientID of the API', async () => {
  const ctx = await createTestDatabase();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [],
    githubApp: { clientID: 'Iv1.fakeclient', permissions: { contents: 'read' } },
    valueFile: 'app.a1',
  });

  await seedSecret(ctx, {
    name: 'codex',
    kind: 'oauth',
    rules: [],
    oauth: {
      tokenUrl: 'https://auth.example.com/token',
      clientID: 'fake-client',
      tokenFormat: 'form',
    },
    valueFile: 'codex.a1',
  });

  const rows = await ctx.db
    .selectFrom('secrets')
    .select(['oauth', 'github_app'])
    .orderBy('name')
    .execute();

  const storage = await openStandaloneSecretTables(ctx.db);
  const app = await readSecret(storage, 'app');
  const codex = await readSecret(storage, 'codex');

  expect({ rows, app: app?.githubApp, codex: codex?.oauth }).toStrictEqual({
    rows: [
      {
        oauth: null,
        github_app: '{"clientId":"Iv1.fakeclient","permissions":{"contents":"read"}}',
      },
      {
        oauth:
          '{"tokenUrl":"https://auth.example.com/token","clientId":"fake-client","tokenFormat":"form"}',
        github_app: null,
      },
    ],
    app: { clientID: 'Iv1.fakeclient', permissions: { contents: 'read' } },
    codex: {
      tokenUrl: 'https://auth.example.com/token',
      clientID: 'fake-client',
      tokenFormat: 'form',
    },
  });
});

test('#readSecretGeneration returns undefined for a secret that is gone', async () => {
  const ctx = await createTestDatabase();
  const storage = await openStandaloneSecretTables(ctx.db);
  const generation = await readSecretGeneration(storage, 'gone');

  expect(generation).toBeUndefined();
});
