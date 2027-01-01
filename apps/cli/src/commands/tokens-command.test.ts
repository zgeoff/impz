import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { generateEd25519Key, startStubImpdRelease } from '@impz/daemon/test-utils';
import { openSshChannel } from '@impz/daemon/test-utils/features/open-ssh-channel';
import { openSshClient } from '@impz/daemon/test-utils/features/open-ssh-client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startStubInfoFaultImpd } from '../test-utils/start-stub-info-fault-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ports = claimFreePorts(1, { cleanup: 'manual' });

  stack.defer(ports.release);

  // each program prints its first argument
  const harness = await startTestImpd(stack, {
    rootToken: 'root-token',
    env: { IMP_SSH_PORT: String(ports.take()) },
    guest: {
      exec: (run) => {
        run.stdout.write(`${run.argv.at(-1) ?? ''}\n`);

        return { code: 0 };
      },
    },
  });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  return {
    stack,
    sendRequest,
    client: createImpClient({ url: 'http://impd.test', token: 'root-token', fetch: sendRequest }),
    url: harness.url,
    db: harness.db,
    sshPort: harness.config.sshPort ?? 0,
    createTestImage: harness.createTestImage,
  };
}

test('it refuses a scope a token cannot have', async () => {
  const result = await runCLIInProcess({
    args: ['tokens', 'create', 'ci', '--scope', 'root', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --scope must be one of read, exec, manage\n',
    code: 2,
  });
});

test('it refuses an imp pattern that is not an imp name', async () => {
  const result = await runCLIInProcess({
    args: ['tokens', 'create', 'ci', '--scope', 'exec', '--imps', 'Dev*', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: --imps takes imp names with * for any run of characters, such as dev-*; not Dev*\n',
    code: 2,
  });
});

test('it refuses a private key where a .pub file belongs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-key-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const privateKey = join(directory, 'id_ed25519');

  await writeFile(privateKey, '-----BEGIN OPENSSH PRIVATE KEY-----\n');

  const result = await runCLIInProcess({
    args: ['tokens', 'add-key', 'ci', privateKey, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: `impz: ${privateKey} is a private key; give its .pub file\n`,
    code: 2,
  });
});

test('it refuses a .pub file that holds no key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-key-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const empty = join(directory, 'empty.pub');

  await writeFile(empty, '# nothing\n');

  const result = await runCLIInProcess({
    args: ['tokens', 'add-key', 'ci', empty, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: `impz: ${empty} holds no key\n`, code: 2 });
});

test('it refuses an --ssh-key file that is missing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-key-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const missing = join(directory, 'missing.pub');

  const result = await runCLIInProcess({
    args: ['tokens', 'create', 'ci', '--scope', 'exec', '--ssh-key', missing, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: `impz: cannot read ${missing}: ENOENT: no such file or directory, open '${missing}'\n`,
    code: 2,
  });
});

test.each([
  [
    ['tokens', 'create', 'agent', '--scope', 'manage', '--grantable', 'gh'],
    'impz: --grantable needs --scope manage and --imps, or a manage grant and none on all\n',
  ],
  [
    ['tokens', 'create', 'agent', '--scope', 'exec', '--imps', 'agent-*', '--grantable', 'gh'],
    'impz: --grantable needs --scope manage and --imps, or a manage grant and none on all\n',
  ],
  [
    [
      'tokens',
      'create',
      'agent',
      '--scope',
      'manage',
      '--imps',
      'agent-*',
      '--grantable',
      'Not A Name',
    ],
    'impz: --grantable takes secret names, such as gh,npm; not Not A Name\n',
  ],
  [
    ['tokens', 'create', 'agent', '--scope', 'manage', '--imps', '', '--grantable', 'gh'],
    'impz: --imps takes imp names with * for any run of characters, such as dev-*; not \n',
  ],
  [
    ['tokens', 'create', 'agent', '--scope', 'manage', '--imps', ' , ', '--grantable', 'gh'],
    'impz: --imps takes imp names with * for any run of characters, such as dev-*; not  , \n',
  ],
  [
    ['tokens', 'update', 'agent', '--grantable', 'Not A Name'],
    'impz: --grantable takes secret names, such as gh,npm; not Not A Name\n',
  ],
  [
    [
      'tokens',
      'create',
      'tansy',
      '--scope',
      'manage',
      '--image-ref-prefix',
      'ghcr.io/zgeoff/tansy-',
    ],
    'impz: --image-ref-prefix needs --scope manage and --imps, or a manage grant and none on all\n',
  ],
  [
    [
      'tokens',
      'create',
      'tansy',
      '--scope',
      'manage',
      '--imps',
      'tansy-*',
      '--image-ref-prefix',
      'zgeoff/tansy-',
    ],
    'impz: --image-ref-prefix takes a registry host and the start of a path, such as ghcr.io/org/app-; not zgeoff/tansy-\n',
  ],
  [['tokens', 'update', 'agent'], 'impz: give --grantable, --image-ref-prefix or both\n'],
])('it refuses %p before any call to impd', async (args, stderr) => {
  const result = await runCLIInProcess({
    args: [...args, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1', IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr, code: 2 });
});

test.each([
  [
    ['tokens', 'create', 'agent', '--scope', 'manage', '--imps', 'agent-*', '--grantable', 'gh'],
    'grantableTokens',
    'is older than 0.27.0 and would drop --grantable and make the token without that limit',
  ],
  [
    ['tokens', 'update', 'agent', '--grantable', 'gh'],
    'tokenUpdate',
    'is older than 0.34.0 and would not know tokens.update',
  ],
  [
    [
      'tokens',
      'create',
      'tansy',
      '--scope',
      'manage',
      '--imps',
      'tansy-*',
      '--image-ref-prefix',
      'ghcr.io/zgeoff/tansy-',
    ],
    'tokenImageAdd',
    'has no token image adds and would drop --image-ref-prefix and make a token that adds no image',
  ],
  [
    ['tokens', 'update', 'tansy', '--image-ref-prefix', 'ghcr.io/zgeoff/tansy-'],
    'tokenImageAdd',
    'has no token image adds and would not change the image ref prefix',
  ],
  [
    ['tokens', 'create', 'ci', '--grant', 'exec:project=shop', '--grant', 'read:all'],
    'tokenGrants',
    'has no grants on tokens and would drop --grant and make the token with --scope and --imps',
  ],
])(
  'it makes no call past the feature check for %p on an impd from before %s',
  async (args, feature, reason) => {
    const ctx = await setupTest();

    const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, { withoutFeatures: [feature] });

    const result = await runCLIInProcess({
      args: [...args, '--human'],
      env: { IMP_URL: older.url, IMP_TOKEN: 'root-token' },
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: `impz: this impd ${reason}; nothing was changed. Upgrade impd, or use an older imp CLI\n`,
      code: 1,
    });

    expect(older.calls).toStrictEqual(['system/features']);
  },
);

test('it creates no token on an impd from before SystemInfo.features', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, { isWithoutFeatureList: true });

  const result = await runCLIInProcess({
    args: [
      'tokens',
      'create',
      'agent',
      '--scope',
      'manage',
      '--imps',
      'agent-*',
      '--grantable',
      'gh',
      '--human',
    ],
    env: { IMP_URL: older.url, IMP_TOKEN: 'root-token' },
  });

  expect(result.code).toBe(1);
  expect(older.calls).toStrictEqual(['system/features']);
});

test('it creates no token when the feature check’s connection drops', async () => {
  const ctx = await setupTest();

  const impd = startStubInfoFaultImpd(ctx.stack, ctx.sendRequest);

  const result = await runCLIInProcess({
    args: [
      'tokens',
      'create',
      'agent',
      '--scope',
      'manage',
      '--imps',
      'agent-*',
      '--grantable',
      'gh',
      '--human',
    ],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'root-token' },
  });

  const tokens = await ctx.client.tokens.list();

  // an older Bun leaves the error's code out of a fetch error's message
  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^impz: (?:ECONNRESET: )?The socket connection was closed unexpectedly\. For more information, pass `verbose: true` in the second argument to fetch\(\)\n$/v,
    ),
    code: 3,
  });

  expect(impd.calls).toStrictEqual(['system/features']);
  expect(tokens.map((token) => token.name)).not.toContain('agent');
});

test('it creates a grantable token on an impd with the feature', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-secret-value' });

  const result = await runCLIInProcess({
    args: [
      'tokens',
      'create',
      'agent',
      '--scope',
      'manage',
      '--imps',
      'agent-*',
      '--grantable',
      'gh',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const tokens: unknown = await ctx.client.tokens.list();

  const received: unknown = result;

  expect(received).toStrictEqual({
    stdout: expect.stringMatching(/^imp_\S+\n$/u),
    stderr: 'impz: token agent made; impd shows its secret only this once\n',
    code: 0,
  });

  expect(tokens).toStrictEqual([
    {
      name: 'agent',
      scope: 'manage',
      imps: ['agent-*'],
      sshKeys: [],
      grantable: ['gh'],
      staleGrantable: [],
      imageRefPrefix: null,
      createdAt: expect.toBeValidDate(),
    },
  ]);
});

test('it sends the grantable list on tokens update to an impd with tokens.update', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-secret-value' });
  await ctx.client.tokens.create({ name: 'agent', scope: 'manage', imps: ['agent-*'] });

  const result = await runCLIInProcess({
    args: ['tokens', 'update', 'agent', '--grantable', 'gh'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
    sshKeys: [],
    grantable: ['gh'],
    staleGrantable: [],
    imageRefPrefix: null,
    createdAt: expect.any(String),
  });
});

test('it clears the grantable list on tokens update with an empty --grantable', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-secret-value' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
    grantable: ['gh'],
  });

  const result = await runCLIInProcess({
    args: ['tokens', 'update', 'agent', '--grantable', ''],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
    sshKeys: [],
    grantable: [],
    staleGrantable: [],
    imageRefPrefix: null,
    createdAt: expect.any(String),
  });
});

test('it creates a token with an image ref prefix and shows it in tokens list', async () => {
  const ctx = await setupTest();

  await runCLIInProcess({
    args: [
      'tokens',
      'create',
      'tansy',
      '--scope',
      'manage',
      '--imps',
      'tansy-*',
      '--image-ref-prefix',
      'ghcr.io/zgeoff/tansy-',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const listed = await runCLIInProcess({
    args: ['tokens', 'list', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const lines: unknown = listed.stdout.split('\n').map((line) => line.trimEnd());

  expect(lines).toStrictEqual([
    'NAME   SCOPE   IMPS     GRANTS  GRANTABLE  IMAGE REF PREFIX       SSH KEYS  CREATED',
    expect.stringMatching(
      /^tansy {2}manage {2}tansy-\* {2}- {7}- {10}ghcr\.io\/zgeoff\/tansy- {2}0 {9}\S+$/u,
    ),
    '',
  ]);
});

test('it gives a token an image ref prefix on tokens update', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'tansy', scope: 'manage', imps: ['tansy-*'] });

  const result = await runCLIInProcess({
    args: ['tokens', 'update', 'tansy', '--image-ref-prefix', 'ghcr.io/zgeoff/tansy-'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    name: 'tansy',
    scope: 'manage',
    imps: ['tansy-*'],
    sshKeys: [],
    grantable: [],
    staleGrantable: [],
    imageRefPrefix: 'ghcr.io/zgeoff/tansy-',
    createdAt: expect.any(String),
  });
});

test('it takes a token’s image ref prefix away on tokens update with an empty --image-ref-prefix', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({
    name: 'tansy',
    scope: 'manage',
    imps: ['tansy-*'],
    imageRefPrefix: 'ghcr.io/zgeoff/tansy-',
  });

  const result = await runCLIInProcess({
    args: ['tokens', 'update', 'tansy', '--image-ref-prefix', '', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const tokens = await ctx.client.tokens.list();

  const lines: unknown = result.stdout.split('\n').map((line) => line.trimEnd());

  expect({ lines, prefixes: tokens.map((token) => token.imageRefPrefix) }).toStrictEqual({
    lines: [
      'NAME   SCOPE   IMPS     GRANTS  GRANTABLE  IMAGE REF PREFIX  SSH KEYS  CREATED',
      expect.stringMatching(/^tansy {2}manage {2}tansy-\* {2}- {7}- {10}- {17}0 {9}\S+$/u),
      '',
    ],
    prefixes: [null],
  });
});

test('it names a token it cannot find on tokens list-keys', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['tokens', 'list-keys', 'ci', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: 'impz: no token named ci\n', code: 1 });
});

test('it sends the grants of --grant and prints them back in the same spelling in tokens list and whoami', async () => {
  const ctx = await setupTest();

  const made = await runCLIInProcess({
    args: ['tokens', 'create', 'ci', '--grant', 'exec:project=shop,label=tier=web', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const listed = await runCLIInProcess({
    args: ['tokens', 'list', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const secret = made.stdout.trim();

  const stored = await ctx.client.tokens.list();

  const whoami = await runCLIInProcess({
    args: ['tokens', 'whoami', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: secret },
  });

  expect({
    made: made.code,
    sent: stored.map((token) => token.grants),
    listed: listed.stdout.split('\n')[1]?.includes('exec:project=shop,label=tier=web'),
    whoami: whoami.stdout.trim(),
  }).toStrictEqual({
    made: 0,
    sent: [[{ scope: 'exec', on: { projects: ['shop'], labels: { tier: 'web' } } }]],
    listed: true,
    whoami: 'token ci: grants exec:project=shop,label=tier=web',
  });
});

test('it sends one grant for each --grant flag', async () => {
  const ctx = await setupTest();

  const made = await runCLIInProcess({
    args: [
      'tokens',
      'create',
      'ci',
      '--grant',
      'exec:project=shop',
      '--grant',
      'read:name=dev-*',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const stored = await ctx.client.tokens.list();

  expect({ code: made.code, sent: stored.map((token) => token.grants) }).toStrictEqual({
    code: 0,
    sent: [
      [
        { scope: 'exec', on: { projects: ['shop'] } },
        { scope: 'read', on: { names: ['dev-*'] } },
      ],
    ],
  });
});

test.each([
  [
    ['--grant', 'exec:all', '--scope', 'exec'],
    'impz: --grant takes the place of --scope and --imps; give one form\n',
  ],
  [
    ['--grant', 'exec:all', '--imps', 'dev-*'],
    'impz: --grant takes the place of --scope and --imps; give one form\n',
  ],
  [[], 'impz: give --scope, or --grant once per grant\n'],
  [
    ['--grant', 'exec'],
    'impz: --grant exec is not <scope>:<selector>, with scope read, exec or manage\n',
  ],
  [
    ['--grant', 'manage:all', '--grantable', 'gh'],
    'impz: --grantable needs --scope manage and --imps, or a manage grant and none on all\n',
  ],
])('it refuses tokens create with %j', async (flags, stderr) => {
  const result = await runCLIInProcess({
    args: ['tokens', 'create', 'ci', ...flags, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr, code: 2 });
});

test('it lets a limited exec token run in its imp and touch no other, and nothing once removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'other' });

  const root = { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' };

  const made = await runCLIInProcess({
    args: ['tokens', 'create', 'runner', '--scope', 'exec', '--imps', 'dev-*', '--human'],
    env: root,
  });

  const limited = { IMP_URL: ctx.url, IMP_TOKEN: made.stdout.trim() };

  const own = await runCLIInProcess({ args: ['exec', 'dev-a', '--', 'echo', 'hi'], env: limited });
  const otherExec = await runCLIInProcess({ args: ['exec', 'other', '--', 'true'], env: limited });
  const otherStop = await runCLIInProcess({ args: ['stop', 'other', '--human'], env: limited });
  const otherProxy = await runCLIInProcess({ args: ['proxy', 'other', '0:80'], env: limited });
  const listed = await runCLIInProcess({ args: ['list', '--human'], env: limited });

  expect(own).toStrictEqual({ code: 0, stdout: 'hi\n', stderr: '' });

  expect(otherExec).toStrictEqual({
    code: 255,
    stdout: '',
    stderr: 'impz: NOT_FOUND: imp other not found\n',
  });

  expect(otherStop).toStrictEqual({ code: 1, stdout: '', stderr: expect.toInclude('NOT_FOUND') });
  expect(otherProxy).toStrictEqual({ code: 1, stdout: '', stderr: expect.toInclude('NOT_FOUND') });
  expect(listed).toStrictEqual({ code: 0, stdout: expect.toInclude('dev-a'), stderr: '' });
  expect(listed.stdout).not.toContain('other');

  await waitFor(async () => {
    const audited = await runCLIInProcess({
      args: ['audit', '--kind', 'api', 'other'],
      env: root,
    });

    expect(JSON.parse(audited.stdout)).toContainEqual(
      expect.objectContaining({
        procedure: 'imps.stop',
        actor: 'token',
        actorName: 'runner',
        outcome: 'NOT_FOUND',
      }),
    );
  });

  await ctx.client.imps.remove({ name: 'other', waitSeconds: 25 });

  await expect(ctx.client.imps.get({ name: 'other' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const missingExec = await runCLIInProcess({
    args: ['exec', 'other', '--', 'true'],
    env: limited,
  });

  expect(missingExec).toStrictEqual(otherExec);

  await runCLIInProcess({ args: ['tokens', 'remove', 'runner', '--human'], env: root });

  const after = await runCLIInProcess({ args: ['list', '--human'], env: limited });

  expect(after).toStrictEqual({ code: 1, stdout: '', stderr: expect.toInclude('unauthorized') });
});

test('it lists the ssh key of a token, names the token in the audit of its login, and refuses the key once unbound', async () => {
  const ctx = await setupTest();
  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-key-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const key = generateEd25519Key();
  const publicKey = join(directory, 'id_ed25519.pub');

  await writeFile(publicKey, `${key.public}\n`);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' };

  await runCLIInProcess({
    args: [
      'tokens',
      'create',
      'laptop',
      '--scope',
      'exec',
      '--imps',
      'dev-*',
      '--ssh-key',
      publicKey,
      '--human',
    ],
    env,
  });

  await createReadyImp(ctx.client, { name: 'prod-a' });

  const login = { host: '127.0.0.1', port: ctx.sshPort, username: 'dev-a' };

  const client = await openSshClient({ ...login, privateKey: key.private });

  const opened = await openSshChannel((done) => {
    client.exec('in', done);
  });

  const ran = await opened.result;

  await expect(
    openSshClient({ ...login, username: 'prod-a', privateKey: key.private }),
  ).rejects.toThrow('All configured authentication methods failed');

  const bound = await runCLIInProcess({ args: ['tokens', 'list-keys', 'laptop', '--human'], env });

  const [fingerprint = ''] = bound.stdout.trim().split(' ');

  const unbound = await runCLIInProcess({
    args: ['tokens', 'remove-key', 'laptop', fingerprint, '--human'],
    env,
  });

  expect(ran).toMatchObject({ code: 0, stdout: 'in\n' });
  expect(fingerprint).toStartWith('SHA256:');
  expect(unbound).toStrictEqual({ code: 0, stdout: '', stderr: '' });

  await expect(openSshClient({ ...login, privateKey: key.private })).rejects.toThrow(
    'All configured authentication methods failed',
  );

  await waitFor(async () => {
    const audited = await runCLIInProcess({
      args: ['audit', '--kind', 'api', 'dev-a'],
      env,
    });

    expect(JSON.parse(audited.stdout)).toContainEqual(
      expect.objectContaining({ actor: 'ssh', actorName: 'laptop', outcome: 'ok' }),
    );
  });
});

test('it prints the secret and the token it creates as one line of JSON', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['tokens', 'create', 'ci', '--scope', 'exec'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect({ printed, stderr: result.stderr, code: result.code }).toStrictEqual({
    printed: {
      secret: expect.stringMatching(/^imp_\S+$/u),
      token: {
        name: 'ci',
        scope: 'exec',
        imps: null,
        sshKeys: [],
        grantable: [],
        staleGrantable: [],
        imageRefPrefix: null,
        createdAt: expect.any(String),
      },
    },
    stderr: '',
    code: 0,
  });
});

test('it lists the tokens as one line of JSON', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const result = await runCLIInProcess({
    args: ['tokens', 'list'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual([
    {
      name: 'ci',
      scope: 'exec',
      imps: null,
      sshKeys: [],
      grantable: [],
      staleGrantable: [],
      imageRefPrefix: null,
      createdAt: expect.any(String),
    },
  ]);
});

test('it prints who the caller is as one line of JSON', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const result = await runCLIInProcess({
    args: ['tokens', 'whoami'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: made.secret },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    kind: 'token',
    name: 'ci',
    scope: 'exec',
    imps: null,
    grants: [{ scope: 'exec', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
  });
});

test('it prints a token it cannot find as a refusal on one line of JSON', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['tokens', 'list-keys', 'ci'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: '{"error":{"kind":"refused","code":"NOT_FOUND","message":"no token named ci"}}\n',
    code: 1,
  });
});

test.each([
  [
    [],
    '[{"fingerprint":"SHA256:Z7Ym/PTFJ0axzZh2wuXHKpN/gOUljPP/CbMB9XcfRKo","type":"ssh-ed25519","comment":"dev@laptop"}]\n',
  ],
  [['--human'], 'SHA256:Z7Ym/PTFJ0axzZh2wuXHKpN/gOUljPP/CbMB9XcfRKo dev@laptop\n'],
])('it prints the key that tokens add-key binds, with flags %j', async (flags, stdout) => {
  const ctx = await setupTest();
  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-key-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const publicKey = join(directory, 'id_ed25519.pub');

  await writeFile(
    publicKey,
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM/Di8NGL+ivHgA/vQuhrlkmpaHQqa1wHnZeD8r8VfUt dev@laptop\n',
  );

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const result = await runCLIInProcess({
    args: ['tokens', 'add-key', 'ci', publicKey, ...flags],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({ stdout, stderr: '', code: 0 });
});

test.each([
  [
    [],
    '[{"fingerprint":"SHA256:Z7Ym/PTFJ0axzZh2wuXHKpN/gOUljPP/CbMB9XcfRKo","type":"ssh-ed25519","comment":"dev@laptop"}]\n',
  ],
  [['--human'], 'SHA256:Z7Ym/PTFJ0axzZh2wuXHKpN/gOUljPP/CbMB9XcfRKo dev@laptop\n'],
])('it lists a token’s keys with tokens list-keys and flags %j', async (flags, stdout) => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  await ctx.client.tokens.addKey({
    name: 'ci',
    key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM/Di8NGL+ivHgA/vQuhrlkmpaHQqa1wHnZeD8r8VfUt dev@laptop',
  });

  const result = await runCLIInProcess({
    args: ['tokens', 'list-keys', 'ci', ...flags],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({ stdout, stderr: '', code: 0 });
});

test('it prints an empty object when it removes a key', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  await ctx.client.tokens.addKey({
    name: 'ci',
    key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM/Di8NGL+ivHgA/vQuhrlkmpaHQqa1wHnZeD8r8VfUt dev@laptop',
  });

  const result = await runCLIInProcess({
    args: ['tokens', 'remove-key', 'ci', 'SHA256:Z7Ym/PTFJ0axzZh2wuXHKpN/gOUljPP/CbMB9XcfRKo'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});

test('it prints an empty object when it removes a token', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const result = await runCLIInProcess({
    args: ['tokens', 'remove', 'ci'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});
