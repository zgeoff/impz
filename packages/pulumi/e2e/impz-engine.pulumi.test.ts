import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { buildImpzProgram } from '../src/test-utils/build-impz-program';
import { buildRelayBody } from '../src/test-utils/build-relay-body';
import { startPulumiProject } from '../src/test-utils/start-pulumi-project';

const isPulumiMissing = Bun.which('pulumi') === null;

async function setupTest() {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('base');
  await impd.client.imps.create({ name: 'worker', image: 'base' });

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
    const grants = await ctx.impd.client.grants.details({ name: 'worker' });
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
  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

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

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const grants = await ctx.impd.client.grants.details({ name: 'worker' });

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
    expect(preview.stderr + preview.stdout).toContain('value');
  },
);

test.skipIf(isPulumiMissing)(
  'it shows a grant that was removed outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(buildRelayBody('dummy-relay-value', 'github'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.impd.client.grants.delete({ name: 'worker', secret: 'relay-key' });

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

  await ctx.impd.client.imps.destroy({ name: 'worker', id: worker.id });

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
    await ctx.impd.client.grants.delete({ name: 'worker', secret: 'relay-key' });
    await ctx.impd.client.tokens.delete({ name: 'dispatcher' });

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
