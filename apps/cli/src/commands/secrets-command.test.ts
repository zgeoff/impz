import { expect, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { createImpClient } from '@impz/client';
import {
  buildMockGithubAppKey,
  createSecretFiles,
  createStubBrokerTokenEndpoint,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createFakeGitHub } from '@zgeoff/testing/github';
import { HttpResponse, http } from 'msw';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startStubInfoFaultImpd } from '../test-utils/start-stub-info-fault-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const github = createFakeGitHub();

  network.use(...github.handlers);

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  return {
    stack,
    dataDir: harness.dataDir,
    db: harness.db,
    sendRequest,
    rootToken,
    client: createImpClient({ url: 'http://impd.test', token: rootToken, fetch: sendRequest }),
    url: harness.url,
    github,
  };
}

test('it refuses a secret value given as a flag, which only stdin may carry', async () => {
  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github', '--value', 'ghp_x', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: unknown flag --value for secrets add (see --help)\n',
    code: 2,
  });
});

test.each([
  [
    'an unknown kind',
    ['--kind', 'gitlab'],
    'impz: --kind must be one of static, oauth, github-app, github, anthropic, npm, custom',
  ],
  [
    'an unknown preset',
    ['--preset', 'gitlab'],
    'impz: --preset must be one of github, anthropic, npm',
  ],
  ['no kind and no preset', [], 'impz: give one of --kind and --preset'],
  [
    'both a kind and a preset',
    ['--kind', 'static', '--preset', 'github'],
    'impz: give one of --kind and --preset',
  ],
  ['a static kind without hosts', ['--kind', 'static'], 'impz: --hosts: needs at least one host'],
  ['a custom kind without hosts', ['--kind', 'custom'], 'impz: --hosts: needs at least one host'],
  [
    'hosts on a preset',
    ['--preset', 'github', '--hosts', 'api.github.com'],
    'impz: --preset github takes no --hosts',
  ],
  [
    'a header on a preset',
    ['--preset', 'npm', '--header', 'x-token'],
    'impz: --preset npm takes no --hosts',
  ],
  [
    'variables on a preset',
    ['--preset', 'anthropic', '--env', 'OTHER_KEY'],
    'impz: --preset anthropic takes no --env',
  ],
  [
    'hosts on a github kind',
    ['--kind', 'github', '--hosts', 'api.github.com'],
    'impz: --kind github takes no --hosts',
  ],
  [
    'a lower-case variable name',
    ['--kind', 'static', '--hosts', 'api.example.com', '--env', 'api_key'],
    'impz: --env: must be an upper-case variable name',
  ],
  [
    'an oauth kind without hosts',
    ['--kind', 'oauth', '--token-url', 'https://a.example.com/t', '--client-id', 'c'],
    'impz: --hosts: needs at least one host',
  ],
  [
    'an oauth kind without a token URL and client ID',
    ['--kind', 'oauth', '--hosts', 'api.example.com'],
    'impz: --token-url and --client-id: needs a token URL and a client id',
  ],
  [
    'an oauth kind without a client ID',
    ['--kind', 'oauth', '--hosts', 'api.example.com', '--token-url', 'https://a.example.com/t'],
    'impz: --client-id: Invalid input: expected string, received undefined',
  ],
  [
    'an upstream on an oauth kind',
    [
      '--kind',
      'oauth',
      '--hosts',
      'svc.imp.internal',
      '--upstream',
      'http://172.17.0.1:18081',
      '--token-url',
      'https://a.example.com/t',
      '--client-id',
      'c',
    ],
    'impz: --hosts: an oauth secret cannot have an upstream; it is for kind static',
  ],
  [
    'an http token URL',
    [
      '--kind',
      'oauth',
      '--hosts',
      'api.example.com',
      '--token-url',
      'http://a.example.com/t',
      '--client-id',
      'c',
    ],
    'impz: --token-url: Invalid URL',
  ],
  [
    'an unknown token format',
    [
      '--kind',
      'oauth',
      '--hosts',
      'api.example.com',
      '--token-url',
      'https://a.example.com/t',
      '--client-id',
      'c',
      '--token-format',
      'xml',
    ],
    'impz: --token-format: Invalid option: expected one of "json"|"form"',
  ],
  [
    'oauth flags on a static kind',
    ['--kind', 'static', '--hosts', 'api.example.com', '--client-id', 'c'],
    'impz: --kind static takes no --token-url and --client-id',
  ],
  [
    'oauth flags on a custom kind',
    ['--kind', 'custom', '--hosts', 'api.example.com', '--client-id', 'c'],
    'impz: --kind custom takes no --token-url and --client-id',
  ],
  [
    'a github-app kind without its App',
    ['--kind', 'github-app'],
    'impz: --client-id: needs a client id',
  ],
  [
    'hosts on a github-app kind',
    ['--kind', 'github-app', '--client-id', 'Iv1.fakeclient', '--hosts', 'api.github.com'],
    'impz: --kind github-app takes no --hosts',
  ],
  [
    'oauth flags on a github-app kind',
    [
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--token-url',
      'https://a.example.com/t',
      '--token-format',
      'json',
    ],
    'impz: --kind github-app takes no --token-url, --token-format',
  ],
  [
    'permissions on a github preset',
    ['--preset', 'github', '--permissions', 'contents=read'],
    'impz: --preset github takes no --permissions',
  ],
  [
    'an address as a host',
    ['--kind', 'static', '--hosts', '10.0.0.1'],
    'impz: --hosts: must be a lowercase hostname such as api.example.com',
  ],
  [
    'two rules for one host',
    ['--kind', 'static', '--hosts', 'api.example.com,api.example.com'],
    'impz: --hosts: api.example.com has more than one rule',
  ],
  [
    'an unknown scheme',
    ['--kind', 'static', '--hosts', 'api.example.com', '--scheme', 'digest'],
    'impz: --scheme: Invalid option: expected one of "bearer"|"basic"|"raw"',
  ],
])('it refuses %s before it asks for a value', async (_case, flags, message) => {
  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'api', ...flags, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: `${message}\n`, code: 2 });
});

test.each([
  [['secrets', 'add', 'gh', '--kind', 'github', '--rebind'], 'impz: --rebind needs --replace\n'],
  [
    [
      'secrets',
      'add',
      'op-connect',
      '--kind',
      'custom',
      '--hosts',
      'a.example.com,b.example.com',
      '--upstream',
      'http://172.17.0.1:18081',
    ],
    'impz: --upstream needs exactly one host in --hosts\n',
  ],
  [
    [
      'secrets',
      'add',
      'gh',
      '--kind',
      'github',
      '--hosts',
      'github.com',
      '--upstream',
      'http://172.17.0.1:18081',
    ],
    'impz: --kind github takes no --hosts\n',
  ],
  [
    [
      'secrets',
      'add',
      'op-connect',
      '--kind',
      'custom',
      '--hosts',
      'op-connect.imp.internal',
      '--upstream',
      'http://172.17.0.1:18081/x',
    ],
    'impz: --upstream: must be an origin with no path\n',
  ],
])('it refuses %p before any call to impd', async (args, stderr) => {
  const result = await runCLIInProcess({
    args: [...args, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1', IMP_TOKEN: 'root-token' },
    stdin: 'fake-secret-value\n',
  });

  expect(result).toStrictEqual({ stdout: '', stderr, code: 2 });
});

test.each([
  [
    ['secrets', 'add', 'gh', '--kind', 'github', '--replace'],
    'secretRebind',
    'is older than 0.27.0 and would let --replace change the hosts and keep every grant',
  ],
  [
    ['secrets', 'add', 'gh', '--kind', 'github', '--replace', '--rebind'],
    'secretRebind',
    'is older than 0.27.0 and would let --replace change the hosts and keep every grant',
  ],
  [
    [
      'secrets',
      'add',
      'codex',
      '--kind',
      'oauth',
      '--hosts',
      'chatgpt.com',
      '--token-url',
      'https://auth.example.com/oauth/token',
      '--client-id',
      'fake-client',
      '--token-format',
      'json',
    ],
    'oauthSecrets',
    'has no oauth secrets and would refuse the oauth kind',
  ],
  [
    ['secrets', 'add', 'app', '--kind', 'github-app', '--client-id', 'Iv1.fakeclient'],
    'githubAppSecrets',
    'has no github-app secrets and would refuse the github-app kind',
  ],
  [
    [
      'secrets',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--permissions',
      'contents=read',
    ],
    'grantScopes',
    'is older than 9.0.0 and would drop --permissions unread and let each token have every permission',
  ],
  [
    ['secrets', 'refresh', 'codex'],
    'oauthSecrets',
    'has no oauth secrets and would not know the command',
  ],
  [
    [
      'secrets',
      'add',
      'op-connect',
      '--kind',
      'custom',
      '--hosts',
      'op-connect.imp.internal',
      '--upstream',
      'http://172.17.0.1:18081',
    ],
    'secretUpstream',
    'has no secret upstreams and would send the credential to the host itself',
  ],
  [
    ['secrets', 'add', 'tasks', '--kind', 'static', '--hosts', 'tasks.imp.internal', '--identity'],
    'secretIdentity',
    'has no identity issuer, or is older than identity tokens and would send the service no token that names the imp',
  ],
  [
    ['secrets', 'add', 'gh', '--preset', 'github'],
    'secretPresets',
    'has no static secrets or presets and would refuse a preset or a static secret, and drop --env unread',
  ],
  [
    ['secrets', 'add', 'api', '--kind', 'static', '--hosts', 'api.example.com'],
    'secretPresets',
    'has no static secrets or presets and would refuse a preset or a static secret, and drop --env unread',
  ],
  [
    [
      'secrets',
      'add',
      'codex',
      '--kind',
      'oauth',
      '--hosts',
      'chatgpt.com',
      '--token-url',
      'https://auth.example.com/oauth/token',
      '--client-id',
      'fake-client',
      '--env',
      'OPENAI_API_KEY',
    ],
    'secretPresets',
    'has no static secrets or presets and would refuse a preset or a static secret, and drop --env unread',
  ],
])(
  'it makes no call past the feature check for %p on an impd from before %s',
  async (args, feature, reason) => {
    const ctx = await setupTest();

    const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, { withoutFeatures: [feature] });

    const result = await runCLIInProcess({
      args: [...args, '--human'],
      env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
      stdin: 'fake-secret-value\n',
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: `impz: this impd ${reason}; nothing was changed. Upgrade impd, or use an older imp CLI\n`,
      code: 1,
    });

    expect(older.calls).toStrictEqual(['system/features']);
  },
);

test('it stores no secret that asks for identity on an impd with no issuer', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'tasks',
      '--kind',
      'static',
      '--hosts',
      'tasks.imp.internal',
      '--identity',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no identity issuer, or is older than identity tokens and would send the service no token that names the imp; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  const stored = await ctx.client.secrets.list();

  expect(stored).toStrictEqual([]);
});

test.each([
  ['a preset', ['--preset', 'github', '--identity']],
  ['an old preset kind', ['--kind', 'github', '--identity']],
])('it refuses --identity on %s', async (_title, flags) => {
  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', ...flags, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --identity needs --kind static or oauth; a preset takes none\n',
    code: 2,
  });
});

test('it refuses a --header that is imp-identity', async () => {
  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'tasks',
      '--kind',
      'static',
      '--hosts',
      'tasks.imp.internal',
      '--header',
      'imp-identity',
      '--human',
    ],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --header: must not be imp-identity, which the broker sets to name the imp\n',
    code: 2,
  });
});

test('it replaces no secret on an impd from before SystemInfo.features', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, { isWithoutFeatureList: true });

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github', '--replace', '--human'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  expect(result.code).toBe(1);
  expect(older.calls).toStrictEqual(['system/features']);
});

test('it replaces no secret when the feature check’s connection drops', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-old-value' });

  const impd = startStubInfoFaultImpd(ctx.stack, ctx.sendRequest);

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github', '--replace', '--human'],
    env: { IMP_URL: impd.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  // an older Bun leaves the error's code out of a fetch error's message
  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^impz: (?:ECONNRESET: )?The socket connection was closed unexpectedly\. For more information, pass `verbose: true` in the second argument to fetch\(\)\n$/v,
    ),
    code: 3,
  });

  expect(impd.calls).toStrictEqual(['system/features']);
});

test('it replaces a secret on an impd with the feature', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-old-value' });

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github', '--replace', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  expect(result).toStrictEqual({
    stdout: [
      'NAME  KIND    STATE  PERMISSIONS  HOSTS                                         IMPS',
      'gh    static  -      -            github.com,api.github.com,uploads.github.com  -',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it adds a plain secret without a feature check, even on an impd from before SystemInfo.features', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, { isWithoutFeatureList: true });

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github', '--human'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  expect(result.code).toBe(0);
  expect(older.calls).toStrictEqual(['secrets/add']);
});

test('it says until when an added oauth secret’s access token is valid', async () => {
  const ctx = await setupTest();

  // an access token whose JWT expiry is 2030-01-01T00:00:00Z
  const accessToken = `e30.${Buffer.from(JSON.stringify({ exp: 1_893_456_000 })).toString('base64url')}.sig`;
  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);
  endpoint.issue('fake-refresh', { access_token: accessToken, refresh_token: 'fake-refresh-1' });

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'codex',
      '--kind',
      'oauth',
      '--hosts',
      'chatgpt.com',
      '--token-url',
      'https://auth.example.com/oauth/token',
      '--client-id',
      'fake-client',
      '--token-format',
      'json',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-refresh\n',
  });

  expect(result).toStrictEqual({
    stdout: [
      'NAME   KIND   STATE                                 PERMISSIONS  HOSTS        IMPS',
      'codex  oauth  ready until 2030-01-01T00:00:00.000Z  -            chatgpt.com  -',
      '',
    ].join('\n'),
    stderr: 'impz: codex signed in, access token valid until 2030-01-01T00:00:00.000Z\n',
    code: 0,
  });
});

test('it adds a github-app secret from a PEM on stdin and says GitHub accepted its key', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const now = Date.UTC(2029, 11, 31, 23);
  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken, brokerNow: () => now });

  const github = createFakeGitHub({ clock: { now: () => now } });

  network.use(...github.handlers);

  const app = github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--human',
    ],
    env: { IMP_URL: harness.url, IMP_TOKEN: rootToken },
    stdin: app.privateKey,
  });

  expect(result).toStrictEqual({
    stdout: [
      'NAME  KIND        STATE                                   PERMISSIONS  HOSTS                                         IMPS',
      'app   github-app  ready (as of 2029-12-31T23:00:00.000Z)  all          github.com,api.github.com,uploads.github.com  -',
      '',
    ].join('\n'),
    stderr: "impz: GitHub accepted app's App key and client ID\n",
    code: 0,
  });
});

test('it replaces a github-app secret’s key, and rebinds it to another App only with --rebind', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });
  const other = ctx.github.apps.seed({ clientID: 'Iv1.otherclient' });

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const rotatedKey = buildMockGithubAppKey().privateKeyPem;

  ctx.github.apps.update(app.id, { privateKey: rotatedKey });

  const rotated = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--replace',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: rotatedKey,
  });

  expect(rotated.code).toBe(0);

  const refused = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.otherclient',
      '--replace',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: other.privateKey,
  });

  expect(refused.code).toBe(1);
  expect(refused.stderr).toInclude('a rebind (--rebind) drops its grants');

  const rebound = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.otherclient',
      '--replace',
      '--rebind',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: other.privateKey,
  });

  const listed = await ctx.client.secrets.list();

  expect(rebound.code).toBe(0);
  expect(listed).toMatchObject([{ name: 'app', githubApp: { clientId: 'Iv1.otherclient' } }]);
});

test('it stores nothing when stdin gives no github-app private key', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: '\n',
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: no value given; nothing stored\n',
    code: 2,
  });

  const secrets = await ctx.client.secrets.list();

  expect(secrets).toBeEmpty();
});

test('it says why an added oauth secret failed its sign-in', async () => {
  const ctx = await setupTest();

  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'codex',
      '--kind',
      'oauth',
      '--hosts',
      'chatgpt.com',
      '--token-url',
      'https://auth.example.com/oauth/token',
      '--client-id',
      'fake-client',
      '--token-format',
      'json',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-refresh\n',
  });

  expect(result).toStrictEqual({
    stdout: [
      'NAME   KIND   STATE                        PERMISSIONS  HOSTS        IMPS',
      'codex  oauth  needs_login (invalid_grant)  -            chatgpt.com  -',
      '',
    ].join('\n'),
    stderr: 'impz: codex is needs_login: invalid_grant\n',
    code: 0,
  });
});

test('it prints a refreshed oauth secret that is ready', async () => {
  const ctx = await setupTest();

  // an access token whose JWT expiry is 2030-01-01T00:00:00Z
  const accessToken = `e30.${Buffer.from(JSON.stringify({ exp: 1_893_456_000 })).toString('base64url')}.sig`;
  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);

  endpoint.issue('fake-refresh', {
    access_token: 'first-access',
    expires_in: 3600,
    refresh_token: 'fake-refresh-1',
  });

  endpoint.issue('fake-refresh-1', { access_token: accessToken, refresh_token: 'fake-refresh-2' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh',
    rules: [{ host: 'chatgpt.com', header: 'authorization', scheme: 'bearer' }],
    oauth: {
      tokenUrl: 'https://auth.example.com/oauth/token',
      clientId: 'fake-client',
      tokenFormat: 'json',
    },
  });

  const result = await runCLIInProcess({
    args: ['secrets', 'refresh', 'codex', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const listed = await runCLIInProcess({
    args: ['secrets', 'list', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(endpoint.requests.map((request) => request.refreshToken)).toStrictEqual([
    'fake-refresh',
    'fake-refresh-1',
  ]);

  expect(listed).toStrictEqual(result);

  expect(result).toStrictEqual({
    stdout: [
      'NAME   KIND   STATE                                 PERMISSIONS  HOSTS        IMPS',
      'codex  oauth  ready until 2030-01-01T00:00:00.000Z  -            chatgpt.com  -',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it exits 1 for a refreshed oauth secret that is not ready', async () => {
  const ctx = await setupTest();

  network.use(
    http.post('https://auth.example.com/oauth/token', () =>
      HttpResponse.json({ error: 'temporarily_unavailable' }, { status: 503 }),
    ),
  );

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh',
    rules: [{ host: 'chatgpt.com', header: 'authorization', scheme: 'bearer' }],
    oauth: {
      tokenUrl: 'https://auth.example.com/oauth/token',
      clientId: 'fake-client',
      tokenFormat: 'json',
    },
  });

  const result = await runCLIInProcess({
    args: ['secrets', 'refresh', 'codex'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    name: 'codex',
    kind: 'oauth',
    rules: [{ host: 'chatgpt.com', header: 'authorization', scheme: 'bearer' }],
    env: [],
    imps: [],
    createdAt: expect.any(String),
    generation: expect.any(String),
    oauth: {
      tokenUrl: 'https://auth.example.com/oauth/token',
      clientId: 'fake-client',
      tokenFormat: 'json',
      status: 'pending',
      expiresAt: null,
      refreshedAt: null,
      error: 'HTTP 503',
      idClaims: null,
    },
  });

  expect(result.stderr).toBe(
    '{"error":{"kind":"refused","code":"SECRET_NOT_READY","message":"codex is pending: HTTP 503"}}\n',
  );

  expect(result.code).toBe(1);
});

test('it shows a state column on secrets list, with a dash for other kinds', async () => {
  const ctx = await setupTest();

  network.use(
    http.post('https://auth.example.com/oauth/token', () =>
      HttpResponse.json({ error: 'refresh_token_reused' }, { status: 400 }),
    ),
  );

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-secret-value' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh',
    rules: [{ host: 'chatgpt.com', header: 'authorization', scheme: 'bearer' }],
    oauth: {
      tokenUrl: 'https://auth.example.com/oauth/token',
      clientId: 'fake-client',
      tokenFormat: 'json',
    },
  });

  const result = await runCLIInProcess({
    args: ['secrets', 'list', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: [
      'NAME   KIND    STATE                               PERMISSIONS  HOSTS                                         IMPS',
      'codex  oauth   needs_login (refresh_token_reused)  -            chatgpt.com                                   -',
      'gh     static  -                                   -            github.com,api.github.com,uploads.github.com  -',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it sends a secret upstream in the rule to an impd that knows it', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'op-connect',
      '--kind',
      'static',
      '--hosts',
      'op-connect.imp.internal',
      '--upstream',
      'http://172.17.0.1:18081',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-token\n',
  });

  const secrets: unknown = await ctx.client.secrets.list();

  expect(result).toStrictEqual({
    stdout:
      'NAME        KIND    STATE  PERMISSIONS  HOSTS                                               IMPS\nop-connect  static  -      -            op-connect.imp.internal -> http://172.17.0.1:18081  -\n',
    stderr: '',
    code: 0,
  });

  expect(secrets).toStrictEqual([
    {
      name: 'op-connect',
      kind: 'static',
      rules: [
        {
          host: 'op-connect.imp.internal',
          header: 'authorization',
          scheme: 'bearer',
          upstream: 'http://172.17.0.1:18081',
        },
      ],
      env: [],
      imps: [],
      createdAt: expect.toBeValidDate(),
      generation: expect.any(String),
    },
  ]);
});

test.each([
  [
    'a static kind',
    ['--kind', 'static', '--hosts', 'api.example.com'],
    'NAME     KIND    STATE  PERMISSIONS  HOSTS            IMPS\nlantern  static  -      -            api.example.com  -\n',
  ],
  [
    'the github preset',
    ['--preset', 'github'],
    'NAME     KIND    STATE  PERMISSIONS  HOSTS                                         IMPS\nlantern  static  -      -            github.com,api.github.com,uploads.github.com  -\n',
  ],
])(
  'it stores the value from stdin without its newline for %s, and never prints it',
  async (_case, flags, stdout) => {
    const ctx = await setupTest();

    const result = await runCLIInProcess({
      args: ['secrets', 'add', 'lantern', ...flags, '--human'],
      env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
      stdin: 'meadow-lantern-value\n',
    });

    const files = createSecretFiles(ctx.dataDir);
    const values = files.list().map((path) => files.read(path));

    expect(result).toStrictEqual({ stdout, stderr: '', code: 0 });
    expect(values).toStrictEqual(['meadow-lantern-value']);
  },
);

test('it stores a preset as a static secret with the preset’s hosts and variables', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'npm', '--preset', 'npm', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-token\n',
  });

  const secrets: unknown = await ctx.client.secrets.list();

  expect(result.code).toBe(0);

  expect(secrets).toStrictEqual([
    {
      name: 'npm',
      kind: 'static',
      rules: [{ host: 'registry.npmjs.org', header: 'authorization', scheme: 'bearer' }],
      env: ['NPM_TOKEN'],
      imps: [],
      createdAt: expect.toBeValidDate(),
      generation: expect.any(String),
    },
  ]);
});

test('it stores a secret given an older kind name in the new shape', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'claude', '--kind', 'anthropic', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-token\n',
  });

  const secrets: unknown = await ctx.client.secrets.list();

  expect(result.code).toBe(0);

  expect(secrets).toStrictEqual([
    {
      name: 'claude',
      kind: 'static',
      rules: [{ host: 'api.anthropic.com', header: 'x-api-key', scheme: 'raw' }],
      env: ['ANTHROPIC_API_KEY'],
      imps: [],
      createdAt: expect.toBeValidDate(),
      generation: expect.any(String),
    },
  ]);
});

test('it stores the variables --env names with a static secret', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'api',
      '--kind',
      'static',
      '--hosts',
      'api.example.com',
      '--env',
      'EXAMPLE_TOKEN, OTHER_TOKEN',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-token\n',
  });

  const secrets = await ctx.client.secrets.list();

  expect(result.code).toBe(0);
  expect(secrets[0]?.env).toStrictEqual(['EXAMPLE_TOKEN', 'OTHER_TOKEN']);
});

test('it stores nothing when stdin gives an empty value', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: '\n',
  });

  const secrets = await ctx.client.secrets.list();

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: no value given; nothing stored\n',
    code: 2,
  });

  expect(secrets).toBeEmpty();
});

test('it adds a github-app secret with its permissions and lists them', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const added = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'build',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--permissions',
      'contents=write,pull_requests=write',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: app.privateKey,
  });

  const listed = await runCLIInProcess({
    args: ['secrets', 'list'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(added.code).toBe(0);

  expect(JSON.parse(listed.stdout)).toMatchObject([
    {
      name: 'build',
      githubApp: {
        permissions: { contents: 'write', pull_requests: 'write' },
        status: 'ready',
        error: null,
      },
    },
  ]);
});

test('it refuses a github-app secret whose test fails, with GitHub’s status and message, and stores nothing', async () => {
  const ctx = await setupTest();

  ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'build',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--permissions',
      'actions=write',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: buildMockGithubAppKey().privateKeyPem,
  });

  expect(result.code).toBe(1);
  expect(result.stderr).toInclude('HTTP 401 from GitHub: A JSON web token could not be decoded');

  const stored = await ctx.client.secrets.list();

  expect(stored).toStrictEqual([]);
});

test.each([
  ['a pair with no level', 'contents'],
  ['an empty pair', 'contents=write,'],
])('it refuses --permissions with %s', async (_name, flag) => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: [
      'secrets',
      'add',
      'build',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--permissions',
      flag,
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: buildMockGithubAppKey().privateKeyPem,
  });

  expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('--permissions') });
});

test('it exits 1 for a refreshed github-app secret whose test fails, and shows the failure', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  // the App's key was replaced on GitHub, so the stored one no longer signs for it
  ctx.github.apps.update(app.id, { privateKey: buildMockGithubAppKey().privateKeyPem });

  const result = await runCLIInProcess({
    args: ['secrets', 'refresh', 'app', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.code).toBe(1);
  expect(result.stdout).toInclude('failed (HTTP 401 from GitHub)');
  expect(result.stderr).toInclude('app is failed: HTTP 401 from GitHub');
});

test('it prints the secret it adds as one line of JSON', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['secrets', 'add', 'gh', '--kind', 'github'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect({ printed, stderr: result.stderr, code: result.code }).toStrictEqual({
    printed: {
      name: 'gh',
      kind: 'static',
      rules: [
        { host: 'github.com', header: 'authorization', scheme: 'basic', user: 'x-access-token' },
        { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
        { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
      ],
      env: ['GH_TOKEN', 'GITHUB_TOKEN'],
      imps: [],
      createdAt: expect.any(String),
      generation: expect.any(String),
      droppedGrants: 0,
    },
    stderr: '',
    code: 0,
  });
});

test('it prints an empty object when it removes a secret', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-secret-value' });

  const result = await runCLIInProcess({
    args: ['secrets', 'remove', 'gh'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});
