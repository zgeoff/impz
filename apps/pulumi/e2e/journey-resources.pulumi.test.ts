import { expect, onTestFinished, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { HttpResponse, http } from 'msw';
import { buildImpzProgram } from '../src/test-utils/build-impz-program';
import { buildRelayBody } from '../src/test-utils/build-relay-body';
import { startPulumiProject } from '../src/test-utils/start-pulumi-project';

const isPulumiMissing = Bun.which('pulumi') === null;

async function setupTest() {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('base');

  await createReadyImp(impd.client, { name: 'worker', image: 'base' });

  const project = await startPulumiProject('');

  onTestFinished(project.remove);

  const writeBody = (body: string) =>
    project.writeProgram(buildImpzProgram({ url: impd.url, token: TEST_TOKEN, body }));

  return {
    impd,
    project,
    writeBody,
    countCalls: (procedure: string) =>
      impd.calls.filter((call) => call.procedure === procedure).length,
  };
}

test.skipIf(isPulumiMissing)(
  'it creates a secret, a grant and a token through an explicit provider with no environment',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const secrets = await ctx.impd.client.secrets.list();
    const grants = await ctx.impd.client.grants.list({ name: 'worker' });
    const tokens = await ctx.impd.client.tokens.list();

    expect(up.exitCode).toBe(0);
    expect(secrets.map((secret) => secret.name)).toStrictEqual(['relay-key']);
    expect(grants.map((grant) => grant.secret)).toStrictEqual(['relay-key']);
    expect(tokens.map((token) => token.name)).toContain('dispatcher');
  },
);

test.skipIf(isPulumiMissing)('it keeps the grants of a secret whose value is rotated', async () => {
  const ctx = await setupTest();

  await ctx.writeBody(buildRelayBody('dummy-first-value', 'github'));
  await ctx.project.run(['up', '--yes', '--skip-preview']);
  await ctx.writeBody(buildRelayBody('dummy-second-value', 'github'));

  const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
  const grants = await ctx.impd.client.grants.list({ name: 'worker' });

  expect(up.exitCode).toBe(0);
  expect(grants.map((grant) => grant.secret)).toStrictEqual(['relay-key']);
  expect(ctx.countCalls('grants/add')).toBe(1);
});

test.skipIf(isPulumiMissing)(
  'it adds the grants again and updates the token in the same up as a rebind',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'npm'));

    const up = await ctx.project.run(['up', '--yes']);
    const grants = await ctx.impd.client.grants.list({ name: 'worker' });

    expect(up.exitCode).toBe(0);
    expect(grants.map((grant) => grant.secret)).toStrictEqual(['relay-key']);
    expect(ctx.countCalls('grants/add')).toBe(2);
    expect(ctx.countCalls('tokens/update')).toBe(1);
  },
);

test.skipIf(isPulumiMissing)(
  'it fails the preview of a move to oauth that leaves the value as it is',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);

    await ctx.writeBody(`
new impz.Secret('relay', {
  name: 'relay-key',
  value: 'dummy-relay-value',
  binding: {
    kind: 'oauth',
    rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
    oauth: { tokenUrl: 'https://auth.example.com/token', clientId: 'relay-client' },
  },
}, opts);
`);

    const preview = await ctx.project.run(['preview']);

    expect(preview.exitCode).not.toBe(0);

    expect(preview.stderr + preview.stdout).toContain(
      'a rebind of an oauth secret, or a move between static and oauth, needs a new value too',
    );
  },
);

test.skipIf(isPulumiMissing)(
  'it shows a grant that was removed outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.impd.client.grants.remove({ name: 'worker', secret: 'relay-key' });

    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);

    expect(refresh.exitCode).toBe(0);
    expect(refresh.stdout).toContain('Grant');
    expect(preview.stdout).toContain('+ impz:index:Grant');
  },
);

test.skipIf(isPulumiMissing)('it shows a grant whose imp is gone on refresh', async () => {
  const ctx = await setupTest();

  await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
  await ctx.project.run(['up', '--yes', '--skip-preview']);

  const worker = await ctx.impd.client.imps.get({ name: 'worker' });

  await ctx.impd.client.imps.remove({ name: 'worker', id: worker.id, waitSeconds: 25 });

  const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
  const exported = await ctx.project.run(['stack', 'export']);

  expect(refresh.exitCode).toBe(0);
  expect(exported.stdout).not.toContain('impz:index:Grant');
});

test.skipIf(isPulumiMissing)(
  'it adopts a secret, a token and a grant, and the next up writes only the secret value that impd never reveals',
  async () => {
    const ctx = await setupTest();

    await ctx.impd.client.secrets.add({
      name: 'relay-key',
      value: 'dummy-relay-value',
      preset: 'github',
    });

    await ctx.impd.client.tokens.create({
      name: 'dispatcher',
      scope: 'manage',
      imps: ['disp-*'],
      grantable: ['relay-key'],
    });

    await ctx.impd.client.grants.add({ name: 'worker', secret: 'relay-key', filter: null });

    const addsBefore = ctx.countCalls('secrets/add');
    const grantsBefore = ctx.countCalls('grants/add');

    await ctx.writeBody(`
const relay = new impz.Secret('relay', {
  name: 'relay-key',
  value: 'dummy-relay-value',
  binding: { preset: 'github' },
}, { ...opts, import: 'relay-key' });
new impz.Grant('worker-relay', { imp: 'worker', secret: 'relay-key' }, { ...opts, import: 'worker/relay-key' });
new impz.Token('dispatcher', {
  name: 'dispatcher',
  scope: 'manage',
  imps: ['disp-*'],
  grantable: ['relay-key'],
}, { ...opts, import: 'dispatcher' });
`);

    const adopt = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const again = await ctx.project.run(['up', '--yes', '--skip-preview']);

    expect(adopt.exitCode).toBe(0);
    expect(again.stdout).toContain('5 unchanged');
    expect(ctx.countCalls('secrets/add')).toBe(addsBefore + 1);
    expect(ctx.countCalls('grants/add')).toBe(grantsBefore);
    expect(ctx.countCalls('tokens/update')).toBe(0);
  },
);

test.skipIf(isPulumiMissing)(
  'it destroys what pulumi made when impd has lost some of it',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.impd.client.grants.remove({ name: 'worker', secret: 'relay-key' });
    await ctx.impd.client.tokens.remove({ name: 'dispatcher' });

    const destroy = await ctx.project.run(['destroy', '--yes', '--skip-preview']);
    const secrets = await ctx.impd.client.secrets.list();

    expect(destroy.exitCode).toBe(0);
    expect(secrets).toStrictEqual([]);
  },
);

test.skipIf(isPulumiMissing)(
  'it writes no secret to a log, a diagnostic or the plain state',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));

    const up = await ctx.project.run(['up', '--yes', '--skip-preview', '--logtostderr', '-v=9']);
    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const plain = await ctx.project.run(['stack', 'export']);
    const revealed = await ctx.project.run(['stack', 'export', '--show-secrets']);

    const tokenSecret =
      /"plaintext": "\\"(?<secret>imp_[^"\\]+)\\""/u.exec(revealed.stdout)?.groups?.['secret'] ??
      '';

    const everything = [up, refresh, plain].map((run) => run.stdout + run.stderr).join('\n');

    expect(tokenSecret).not.toBe('');
    expect(everything).not.toContain('dummy-relay-value');
    expect(everything).not.toContain(TEST_TOKEN);
    expect(everything).not.toContain(tokenSecret);
  },
);

test.skipIf(isPulumiMissing)(
  'it writes no secret to a log, a diagnostic or an error when an up fails',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(`
const relay = new impz.Secret('relay', {
  name: 'relay-key',
  value: 'dummy-relay-value',
  binding: { preset: 'github' },
}, opts);
const token = new impz.Token('dispatcher', {
  name: 'dispatcher',
  scope: 'manage',
  imps: ['disp-*'],
  grantable: [relay.ref],
}, opts);
new impz.Grant('missing-relay', { imp: 'missing', secret: relay.ref }, { ...opts, dependsOn: [token] });
`);

    const up = await ctx.project.run(['up', '--yes', '--skip-preview', '--logtostderr', '-v=9']);
    const revealed = await ctx.project.run(['stack', 'export', '--show-secrets']);

    const tokenSecret =
      /"plaintext": "\\"(?<secret>imp_[^"\\]+)\\""/u.exec(revealed.stdout)?.groups?.['secret'] ??
      '';

    const everything = up.stdout + up.stderr;

    expect(up.exitCode).not.toBe(0);
    expect(everything).toContain('grants.add with NOT_FOUND');
    expect(tokenSecret).not.toBe('');
    expect(everything).not.toContain('dummy-relay-value');
    expect(everything).not.toContain(TEST_TOKEN);
    expect(everything).not.toContain(tokenSecret);
  },
);

test.skipIf(isPulumiMissing)(
  'it previews a rebind as an update of the secret, the grant and the token, and writes nothing',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'npm'));

    const before = ctx.impd.calls.length;

    const preview = await ctx.project.run(['preview', '--diff']);

    const writes = ctx.impd.calls
      .slice(before)
      .filter((call) => /\/(?:add|create|update|delete|addKey|removeKey)$/u.test(call.procedure));

    expect(preview.exitCode).toBe(0);
    expect(writes).toStrictEqual([]);
    expect(preview.stdout).toMatch(/~ impz:index:Secret/u);
    expect(preview.stdout).toMatch(/~ impz:index:Grant/u);
    expect(preview.stdout).toMatch(/~ impz:index:Token/u);
  },
);

test.skipIf(isPulumiMissing)(
  'it previews a rotation as an update of the secret alone, which the provider answers itself',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-first-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.writeBody(buildRelayBody('dummy-second-value', 'github'));

    const preview = await ctx.project.run(['preview', '--diff']);

    // Had the engine skipped the provider's preview, the secret would give no ref, and the grant
    // and the token would plan an update on unknown inputs.
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toMatch(/~ impz:index:Secret/u);
    expect(preview.stdout).not.toMatch(/~ impz:index:Grant/u);
    expect(preview.stdout).not.toMatch(/~ impz:index:Token/u);
  },
);

test.skipIf(isPulumiMissing)(
  'it keeps a binding that the program marked secret out of the plain state',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(`
new impz.Secret('relay', {
  name: 'relay-key',
  value: pulumi.secret('dummy-relay-value'),
  binding: pulumi.secret({
    kind: 'static',
    rules: [{ host: 'marked-host.example.com', header: 'authorization', scheme: 'bearer' }],
  }),
}, opts);
`);

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const plain = await ctx.project.run(['stack', 'export']);
    const revealed = await ctx.project.run(['stack', 'export', '--show-secrets']);

    expect(up.exitCode).toBe(0);
    expect(revealed.stdout).toContain('marked-host.example.com');
    expect(plain.stdout).not.toContain('marked-host.example.com');
  },
);

test.skipIf(isPulumiMissing)(
  'it replaces what the provider made, on the new impd, when the provider url changes',
  async () => {
    const ctx = await setupTest();
    const other = await startTestImpd();

    onTestFinished(other.stop);

    const body = `new impz.Secret('relay', {
  name: 'relay-key',
  value: pulumi.secret('dummy-relay-value'),
  binding: { preset: 'github' },
}, opts);`;

    await ctx.project.writeProgram(
      buildImpzProgram({ url: ctx.impd.url, token: TEST_TOKEN, body }),
    );

    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.project.writeProgram(buildImpzProgram({ url: other.url, token: TEST_TOKEN, body }));

    const up = await ctx.project.run(['up', '--yes']);
    const oldSecrets = await ctx.impd.client.secrets.list();
    const newSecrets = await other.client.secrets.list();

    expect(up.exitCode).toBe(0);
    expect(oldSecrets).toStrictEqual([]);
    expect(newSecrets.map((secret) => secret.name)).toStrictEqual(['relay-key']);
  },
);

test.skipIf(isPulumiMissing)(
  'it plans an update for an oauth secret that needs a login after a refresh',
  async () => {
    const ctx = await setupTest();

    const oauth = {
      name: 'relay-key',
      value: 'dummy-refresh',
      kind: 'oauth',
      rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
      oauth: { tokenUrl: 'https://auth.example.com/token', clientId: 'relay-client' },
    } as const;

    network.use(
      http.post(oauth.oauth.tokenUrl, () =>
        HttpResponse.json({ access_token: 'dummy-access', expires_in: 3600 }),
      ),
    );

    await ctx.writeBody(`
new impz.Secret('relay', {
  name: 'relay-key',
  value: pulumi.secret('dummy-refresh'),
  binding: {
    kind: 'oauth',
    rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
    oauth: { tokenUrl: 'https://auth.example.com/token', clientId: 'relay-client' },
  },
}, opts);
`);

    await ctx.project.run(['up', '--yes', '--skip-preview']);

    network.use(
      http.post(oauth.oauth.tokenUrl, () =>
        HttpResponse.json({ error: 'invalid_grant' }, { status: 400 }),
      ),
    );

    await ctx.impd.client.secrets.add({
      name: oauth.name,
      value: oauth.value,
      kind: oauth.kind,
      rules: oauth.rules,
      oauth: { tokenUrl: oauth.oauth.tokenUrl, clientID: oauth.oauth.clientId },
      replace: true,
    });

    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);

    expect(refresh.exitCode).toBe(0);
    expect(refresh.stdout).toMatch(/~ +impz:index:Secret relay updated/u);
    expect(preview.stdout).toMatch(/~ impz:index:Secret/u);
  },
);

test.skipIf(isPulumiMissing)(
  'it imports a secret with no validation warning, and the first up writes the value',
  async () => {
    const ctx = await setupTest();

    await ctx.impd.client.secrets.add({
      name: 'relay-key',
      value: 'dummy-relay-value',
      preset: 'github',
    });

    const env = { IMP_TOKEN: TEST_TOKEN };

    await ctx.project.run(['config', 'set', 'impz:url', ctx.impd.url]);

    const imported = await ctx.project.run(
      ['import', '--yes', '--generate-code=false', 'impz:index:Secret', 'relay', 'relay-key'],
      env,
    );

    await ctx.project.writeProgram(`import * as impz from '@impz/pulumi';
import * as pulumi from '@pulumi/pulumi';

new impz.Secret('relay', {
  name: 'relay-key',
  value: pulumi.secret('dummy-relay-value'),
  binding: { preset: 'github' },
});
`);

    const before = ctx.countCalls('secrets/add');

    const up = await ctx.project.run(['up', '--yes'], env);

    expect(imported.exitCode).toBe(0);
    expect(imported.stdout + imported.stderr).not.toContain('Invalid input');
    expect(up.exitCode).toBe(0);
    expect(ctx.countCalls('secrets/add')).toBe(before + 1);
  },
);
