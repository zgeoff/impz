import { expect, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { createImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildMockGithubAppKey,
  buildMockNewImage,
  createImage,
  createStubBrokerTokenEndpoint,
  createStubGithubAppEndpoint,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { HttpResponse, http } from 'msw';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startStubInfoFaultImpd } from '../test-utils/start-stub-info-fault-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  return {
    stack,
    dataDir: harness.dataDir,
    db: harness.db,
    sendRequest,
    rootToken,
    client: createImpClient({ url: 'http://impd.test', token: rootToken, fetch: sendRequest }),
    url: harness.url,
  };
}

test('it refuses a secret value given as a flag, which only stdin may carry', async () => {
  const result = await runCLIInProcess({
    args: ['secret', 'add', 'gh', '--kind', 'github', '--value', 'ghp_x'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: unknown flag --value for secret add (see --help)\n',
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
    'a github-app kind without its App and installation',
    ['--kind', 'github-app'],
    'impz: --client-id and --installation-id: needs a client id and an installation id',
  ],
  [
    'a github-app kind without an installation',
    ['--kind', 'github-app', '--client-id', 'Iv1.fakeclient'],
    'impz: --installation-id: Invalid input: expected string, received undefined',
  ],
  [
    'a github-app kind with an installation that is not digits',
    ['--kind', 'github-app', '--client-id', 'Iv1.fakeclient', '--installation-id', 'abc'],
    'impz: --installation-id: must be the installation ID, digits only',
  ],
  [
    'hosts on a github-app kind',
    [
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--hosts',
      'api.github.com',
    ],
    'impz: --kind github-app takes no --hosts',
  ],
  [
    'oauth flags on a github-app kind',
    [
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--token-url',
      'https://a.example.com/t',
      '--token-format',
      'json',
    ],
    'impz: --kind github-app takes no --token-url, --token-format',
  ],
  [
    'an installation on a github preset',
    ['--preset', 'github', '--installation-id', '4242'],
    'impz: --preset github takes no --installation-id',
  ],
  [
    'an installation on an oauth kind',
    [
      '--kind',
      'oauth',
      '--hosts',
      'api.example.com',
      '--token-url',
      'https://a.example.com/t',
      '--client-id',
      'c',
      '--installation-id',
      '4242',
    ],
    'impz: --kind oauth takes no --installation-id',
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
    args: ['secret', 'add', 'api', ...flags],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: `${message}\n`, code: 2 });
});

test('it refuses an audit limit outside 1 to 1000', async () => {
  const result = await runCLIInProcess({
    args: ['audit', '--limit', '0'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --limit must be at least 1, not 0\n',
    code: 2,
  });
});

test.each([
  [['secret', 'add', 'gh', '--kind', 'github', '--rebind'], 'impz: --rebind needs --replace\n'],
  [
    [
      'secret',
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
      'secret',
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
      'secret',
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
    args,
    env: { IMP_URL: 'http://127.0.0.1:1', IMP_TOKEN: 'root-token' },
    stdin: 'fake-secret-value\n',
  });

  expect(result).toStrictEqual({ stdout: '', stderr, code: 2 });
});

test.each([
  [
    ['secret', 'add', 'gh', '--kind', 'github', '--replace'],
    'secretRebind',
    'is older than 0.27.0 and would let --replace change the hosts and keep every grant',
  ],
  [
    ['secret', 'add', 'gh', '--kind', 'github', '--replace', '--rebind'],
    'secretRebind',
    'is older than 0.27.0 and would let --replace change the hosts and keep every grant',
  ],
  [
    [
      'secret',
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
    [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
    ],
    'githubAppSecrets',
    'has no github-app secrets and would refuse the github-app kind',
  ],
  [
    [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--permissions',
      'contents=read',
    ],
    'grantScopes',
    'is older than 9.0.0 and would drop --permissions unread and let each token have every permission',
  ],
  [
    ['grant', 'dev', 'app', '--repos', 'widgets'],
    'grantScopes',
    'is older than 9.0.0 and would grant the whole installation',
  ],
  [
    ['secret', 'refresh', 'codex'],
    'oauthSecrets',
    'has no oauth secrets and would not know the command',
  ],
  [
    [
      'secret',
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
    ['secret', 'add', 'tasks', '--kind', 'static', '--hosts', 'tasks.imp.internal', '--identity'],
    'secretIdentity',
    'has no identity issuer, or is older than identity tokens and would send the service no token that names the imp',
  ],
  [
    ['secret', 'add', 'gh', '--preset', 'github'],
    'secretPresets',
    'has no static secrets or presets and would refuse a preset or a static secret, and drop --env unread',
  ],
  [
    ['secret', 'add', 'api', '--kind', 'static', '--hosts', 'api.example.com'],
    'secretPresets',
    'has no static secrets or presets and would refuse a preset or a static secret, and drop --env unread',
  ],
  [
    [
      'secret',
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
      args,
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
      'secret',
      'add',
      'tasks',
      '--kind',
      'static',
      '--hosts',
      'tasks.imp.internal',
      '--identity',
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
    args: ['secret', 'add', 'gh', ...flags],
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
      'secret',
      'add',
      'tasks',
      '--kind',
      'static',
      '--hosts',
      'tasks.imp.internal',
      '--header',
      'imp-identity',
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
    args: ['secret', 'add', 'gh', '--kind', 'github', '--replace'],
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
    args: ['secret', 'add', 'gh', '--kind', 'github', '--replace'],
    env: { IMP_URL: impd.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-secret-value\n',
  });

  // an older Bun leaves the error's code out of a fetch error's message
  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^impz: (?:ECONNRESET: )?The socket connection was closed unexpectedly\. For more information, pass `verbose: true` in the second argument to fetch\(\)\n$/v,
    ),
    code: 1,
  });

  expect(impd.calls).toStrictEqual(['system/features']);
});

test('it replaces a secret on an impd with the feature', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-old-value' });

  const result = await runCLIInProcess({
    args: ['secret', 'add', 'gh', '--kind', 'github', '--replace'],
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
    args: ['secret', 'add', 'gh', '--kind', 'github'],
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
      'secret',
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

test('it adds a github-app secret from a PEM on stdin and says until when its token is valid', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const now = Date.UTC(2029, 11, 31, 23);
  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken, brokerNow: () => now });

  const app = createStubGithubAppEndpoint();
  const key = buildMockGithubAppKey();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.UTC(2030, 0, 1));

  const result = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
    ],
    env: { IMP_URL: harness.url, IMP_TOKEN: rootToken },
    stdin: key.privateKeyPem,
  });

  expect(result).toStrictEqual({
    stdout: [
      'NAME  KIND        STATE                                    PERMISSIONS  HOSTS                                         IMPS',
      'app   github-app  ready (minted 2029-12-31T23:00:00.000Z)  all          github.com,api.github.com,uploads.github.com  -',
      '',
    ].join('\n'),
    stderr: 'impz: app minted a test token\n',
    code: 0,
  });
});

test('it replaces a github-app secret’s key and rebinds it to another installation', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();
  const key = buildMockGithubAppKey();

  network.use(app.handler);
  app.issue('ghs_fake1', () => Date.now() + 3_600_000);
  app.issue('ghs_fake2', () => Date.now() + 3_600_000);
  app.issue('ghs_fake3', () => Date.now() + 3_600_000);
  app.issue('ghs_fake4', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: key.privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const rotated = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--replace',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: buildMockGithubAppKey().privateKeyPem,
  });

  expect(rotated.code).toBe(0);

  const refused = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '9999',
      '--replace',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: key.privateKeyPem,
  });

  expect(refused.code).toBe(1);
  expect(refused.stderr).toInclude('a rebind (--rebind) drops its grants');

  const rebound = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '9999',
      '--replace',
      '--rebind',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: key.privateKeyPem,
  });

  expect(rebound.code).toBe(0);

  expect(app.requests.map((request) => request.installationId)).toStrictEqual([
    '4242',
    '4242',
    '9999',
    '9999',
  ]);
});

test('it stores nothing when stdin gives no github-app private key', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'app',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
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
      'secret',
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
  endpoint.issue('fake-refresh', { access_token: accessToken, refresh_token: 'fake-refresh-1' });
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
    args: ['secret', 'refresh', 'codex'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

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
    args: ['secret', 'refresh', 'codex', '--json'],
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

  expect(result.stderr).toBe('impz: codex is pending: HTTP 503\n');
  expect(result.code).toBe(1);
});

test('it shows a state column on secret ls, with a dash for other kinds', async () => {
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
    args: ['secret', 'ls'],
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
      'secret',
      'add',
      'op-connect',
      '--kind',
      'static',
      '--hosts',
      'op-connect.imp.internal',
      '--upstream',
      'http://172.17.0.1:18081',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: 'fake-token\n',
  });

  const secrets: unknown = await ctx.client.secrets.list();

  expect(result.code).toBe(0);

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

test('it stores a preset as a static secret with the preset’s hosts and variables', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['secret', 'add', 'npm', '--preset', 'npm'],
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
    args: ['secret', 'add', 'claude', '--kind', 'anthropic'],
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
      'secret',
      'add',
      'api',
      '--kind',
      'static',
      '--hosts',
      'api.example.com',
      '--env',
      'EXAMPLE_TOKEN, OTHER_TOKEN',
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
    args: ['secret', 'add', 'gh', '--kind', 'github'],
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

test('it lists the refused broker requests as JSON, none on a new impd', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['audit', '--kind', 'refused', '--json'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '[]\n', stderr: '', code: 0 });
});

test('it lists no refused broker requests from an impd without them', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['brokerRefusals'],
  });

  const result = await runCLIInProcess({
    args: ['audit', '--kind', 'refused'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no audit of refused broker requests and would not know the call; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it grants a secret for the methods and paths given', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'gh', '--methods', 'GET,HEAD', '--paths', '/repos/*/*/issues,/user'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const grants = await ctx.client.grants.details({ name: 'dev' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(grants).toStrictEqual([
    {
      secret: 'gh',
      filter: { methods: ['GET', 'HEAD'], paths: ['/repos/*/*/issues', '/user'] },
      scope: null,
    },
  ]);
});

test('it grants a secret for the whole host without --methods or --paths', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'gh'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const grants = await ctx.client.grants.details({ name: 'dev' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);
});

test('it refuses a path pattern that is not one, before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'gh', '--paths', '/v1/**/x'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: --paths: must be a path such as /v1/messages, with * for one segment and a last /** for the rest\n',
    code: 2,
  });
});

test('it makes no filtered grant on an impd from before grant filters', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['grantFilters'],
  });

  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'gh', '--methods', 'GET'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no grant filters and would grant the whole host; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it lists no grant with its repos on an impd from before grant scopes', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['grantScopes'],
  });

  const result = await runCLIInProcess({
    args: ['grants', 'dev', '--filters'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd is older than 9.0.0 and would not show which repos each grant covers; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it lists each grant with the methods and paths it covers', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/**'] },
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'npm' });

  const result = await runCLIInProcess({
    args: ['grants', 'dev', '--filters'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: [
      'SECRET  METHODS  PATHS      REPOS',
      'gh      GET      /repos/**  -',
      'npm     *        *          -',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it refuses an audit kind other than broker, refused or api', async () => {
  const result = await runCLIInProcess({
    args: ['audit', '--kind', 'tokens'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --kind must be one of broker, refused, api\n',
    code: 2,
  });
});

test('it adds a github-app secret with its permissions and lists them', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  const added = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'build',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--permissions',
      'contents=write,pull_requests=write',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: buildMockGithubAppKey().privateKeyPem,
  });

  const listed = await runCLIInProcess({
    args: ['secret', 'ls', '--json'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(added.code).toBe(0);

  expect(app.requests.map((request) => request.body)).toStrictEqual([
    { permissions: { contents: 'write', pull_requests: 'write' } },
  ]);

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

test('it refuses a github-app secret whose test mint fails, with GitHub’s status and message, and stores nothing', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.refuse(422, 'permissions: actions is not granted');

  const result = await runCLIInProcess({
    args: [
      'secret',
      'add',
      'build',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--permissions',
      'actions=write',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: buildMockGithubAppKey().privateKeyPem,
  });

  expect(result.code).toBe(1);
  expect(result.stderr).toInclude('HTTP 422 from GitHub: permissions: actions is not granted');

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
      'secret',
      'add',
      'build',
      '--kind',
      'github-app',
      '--client-id',
      'Iv1.fakeclient',
      '--installation-id',
      '4242',
      '--permissions',
      flag,
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: buildMockGithubAppKey().privateKeyPem,
  });

  expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('--permissions') });
});

test('it exits 1 for a refreshed github-app secret whose test mint fails, and shows the failure', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  app.refuse(404);

  const result = await runCLIInProcess({
    args: ['secret', 'refresh', 'app'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.code).toBe(1);
  expect(result.stdout).toInclude('failed (HTTP 404 from GitHub)');
  expect(result.stderr).toInclude('app is failed: HTTP 404 from GitHub');
});

test('it grants a github-app secret for the repos given, and shows them in the grants', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const granted = await runCLIInProcess({
    args: ['grant', 'dev', 'app', '--repos', 'widgets,gadgets'],
    env,
  });

  const shown = await runCLIInProcess({ args: ['grants', 'dev', '--filters'], env });

  expect(granted).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(shown).toStrictEqual({
    stdout: ['SECRET  METHODS  PATHS  REPOS', 'app     *        *      widgets,gadgets', ''].join(
      '\n',
    ),
    stderr: '',
    code: 0,
  });
});

test('it grants a github-app secret for every repo with --repos all', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'app', '--repos', 'all'],
    env,
  });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  const grants = await ctx.client.grants.details({ name: 'dev' });

  expect(grants).toStrictEqual([
    { secret: 'app', filter: null, scope: { kind: 'github-app', repositories: 'all' } },
  ]);
});

test('it lists each grant with its repos', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_value' });

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', repositories: ['widgets', 'gadgets'] },
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'npm' });

  const result = await runCLIInProcess({
    args: ['grants', 'dev'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: ['SECRET  REPOS', 'app     widgets,gadgets', 'npm     -', ''].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it lists each grant by name alone on an impd from before grant scopes', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['grantScopes'],
  });

  const result = await runCLIInProcess({
    args: ['grants', 'dev'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: 'gh\n', stderr: '', code: 0 });
  expect(older.calls).toStrictEqual(['system/features', 'grants/list']);
});

test('it prints each grant with its filter and scope with --json', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const result = await runCLIInProcess({
    args: ['grants', 'dev', '--json'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({
    stdout: [{ secret: 'gh', filter: null, scope: null }],
    stderr: '',
    code: 0,
  });
});

test('it refuses a github-app grant without --repos and says to pass it', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const result = await runCLIInProcess({ args: ['grant', 'dev', 'app'], env });

  expect(result.code).toBe(1);
  expect(result.stderr).toContain('--repos');
});

test('it refuses a repo given with its owner before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'app', '--repos', 'acme/widgets'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result.code).toBe(2);
  expect(result.stderr).toContain('drop the owner');
});

test('it refuses --repos on a secret of another kind', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const result = await runCLIInProcess({
    args: ['grant', 'dev', 'gh', '--repos', 'widgets'],
    env,
  });

  expect(result.code).toBe(1);
  expect(result.stderr).toContain('github-app');
  expect(result.stderr).toContain('github');
});
