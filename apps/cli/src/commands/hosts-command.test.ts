import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { faker } from '@faker-js/faker';
import { readHostKeyThumbprint } from '@impz/api';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { createImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildMockNewImage,
  buildStubExecGuest,
  createImage,
  readVmIdentity,
  startStubExecAgent,
  startStubImpdRelease,
  writeVmIdentity,
} from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { probeUpdateReadOnly } from '@impz/shared/test-utils/probe-update-read-only';
import { updateReadOnly } from '@impz/shared/test-utils/update-read-only';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readHostConfig, resolveConfigPath, writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-login-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const env = { HOME: directory, XDG_CONFIG_HOME: directory };
  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  return {
    env,
    directory,
    rootToken,
    db: harness.db,
    dataDir: harness.dataDir,
    stack,
    url: harness.url,
    sendRequest,
    client: createImpClient({ url: 'http://impd.test', token: rootToken, fetch: sendRequest }),
  };
}

test('#login saves the host as current when impd accepts the token', async () => {
  const ctx = await setupTest();

  const login = await runCLIInProcess({
    args: ['login', ctx.url, '--name', 'home'],
    env: ctx.env,
    stdin: `${ctx.rootToken}\n`,
  });

  expect(login).toStrictEqual({
    stdout: `logged in to ${ctx.url} as home, now the current host\n`,
    stderr: '',
    code: 0,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({
    current: 'home',
    hosts: { home: { url: ctx.url, token: ctx.rootToken } },
  });
});

test('#login refuses a URL that is not http(s) and saves nothing', async () => {
  const ctx = await setupTest();

  const login = await runCLIInProcess({
    args: ['login', 'ftp://imp.example'],
    env: ctx.env,
    stdin: 'login-token\n',
  });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: 'impz: not an http(s) URL: ftp://imp.example\n',
    code: 2,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({ current: null, hosts: {} });
});

test('#hosts lists the saved hosts without their tokens', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'home',
    hosts: { home: { url: 'https://home.example', token: 'login-token' } },
  });

  const listed = await runCLIInProcess({ args: ['hosts'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout: '   NAME  URL                   TOKEN\n*  home  https://home.example  saved\n',
    stderr: '',
    code: 0,
  });
});

test('#login saves nothing when impd refuses the token', async () => {
  const ctx = await setupTest();
  const login = await runCLIInProcess({ args: ['login', ctx.url], env: ctx.env, stdin: 'wrong\n' });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: `impz: ${ctx.url} refused the token; nothing saved\n`,
    code: 1,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({ current: null, hosts: {} });
});

test('#login saves nothing when the token is empty', async () => {
  const ctx = await setupTest();

  const login = await runCLIInProcess({
    args: ['login', 'http://127.0.0.1:1'],
    env: ctx.env,
    stdin: '\n',
  });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: 'impz: no token given; nothing saved\n',
    code: 2,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({ current: null, hosts: {} });
});

test('#login saves nothing when impd is out of reach', async () => {
  const ctx = await setupTest();

  const login: unknown = await runCLIInProcess({
    args: ['login', 'http://127.0.0.1:1'],
    env: ctx.env,
    stdin: 'login-token\n',
  });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^impz: cannot check the token with http:\/\/127\.0\.0\.1:1: .+; nothing saved\n$/u,
    ),
    code: 1,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({ current: null, hosts: {} });
});

test('#login saves without asking impd and warns of plain http under --no-verify', async () => {
  const ctx = await setupTest();

  const login = await runCLIInProcess({
    args: ['login', 'http://imp.example:7070', '--no-verify'],
    env: ctx.env,
    stdin: 'login-token\n',
  });

  expect(login).toStrictEqual({
    stdout: 'logged in to http://imp.example:7070 as imp, now the current host\n',
    stderr:
      'impz: warning: http://imp.example:7070 is plain http; the token crosses the network unencrypted\n',
    code: 0,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({
    current: 'imp',
    hosts: { imp: { url: 'http://imp.example:7070', token: 'login-token' } },
  });
});

test('#login leaves a damaged config.json as it was and asks impd nothing', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, { current: null, hosts: {} });

  await writeFile(resolveConfigPath(ctx.env), '{ damaged', { mode: 0o600 });

  const login: unknown = await runCLIInProcess({
    args: ['login', 'http://127.0.0.1:1'],
    env: ctx.env,
    stdin: 'login-token\n',
  });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(/is not valid JSON; fix or remove it\n$/u),
    code: 2,
  });

  const config = await readFile(resolveConfigPath(ctx.env), 'utf8');

  expect(config).toBe('{ damaged');
});

test('#host makes a saved host current on host use', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'home',
    hosts: {
      home: { url: 'https://home.example', token: 'home-token' },
      work: { url: 'https://work.example', token: 'work-token' },
    },
  });

  const used = await runCLIInProcess({ args: ['host', 'use', 'work'], env: ctx.env });

  expect(used.code).toBe(0);
  expect(readHostConfig(ctx.env).current).toBe('work');
});

test('#host refuses a host use of a host it has not saved', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'home',
    hosts: { home: { url: 'https://home.example', token: 'home-token' } },
  });

  const used = await runCLIInProcess({ args: ['host', 'use', 'nope'], env: ctx.env });

  expect(used).toStrictEqual({
    stdout: '',
    stderr: 'impz: no saved host nope (see impz host ls)\n',
    code: 2,
  });

  expect(readHostConfig(ctx.env).current).toBe('home');
});

test('#host forgets the current host and clears current on host rm', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'work',
    hosts: {
      home: { url: 'https://home.example', token: 'home-token' },
      work: { url: 'https://work.example', token: 'work-token' },
    },
  });

  const removed = await runCLIInProcess({ args: ['host', 'rm', 'work'], env: ctx.env });

  expect(removed.code).toBe(0);

  expect(readHostConfig(ctx.env)).toStrictEqual({
    current: null,
    hosts: { home: { url: 'https://home.example', token: 'home-token' } },
  });
});

test('#hostFlag sends the saved token over IMP_TOKEN, with a note', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: null,
    hosts: { work: { url: ctx.url, token: ctx.rootToken } },
  });

  const listed = await runCLIInProcess({
    args: ['--host', 'work', 'ls', '--json'],
    env: { ...ctx.env, IMP_TOKEN: 'ignored' },
  });

  expect(listed).toStrictEqual({
    stdout: '[]\n',
    stderr: 'impz: note: IMP_TOKEN is ignored; work uses its saved token\n',
    code: 0,
  });
});

test.skipIf(!probeUpdateReadOnly())(
  '#hostFlag reads its saved host when the old token file cannot move, and notes the file it left',
  async () => {
    const ctx = await setupTest();

    writeHostConfig(ctx.env, {
      current: null,
      hosts: { work: { url: ctx.url, token: ctx.rootToken } },
    });

    await mkdir(join(ctx.env.XDG_CONFIG_HOME, 'imp'));
    await writeFile(join(ctx.env.XDG_CONFIG_HOME, 'imp', 'token'), 'file-token\n');

    // released before the stack removes the home it locks
    const locks = new DisposableStack();

    ctx.stack.defer(() => {
      locks.dispose();
    });

    updateReadOnly(locks, join(ctx.env.XDG_CONFIG_HOME, 'imp'));

    const listed = await runCLIInProcess({
      args: ['--host', 'work', 'ls', '--json'],
      env: ctx.env,
    });

    const note = `impz: cannot move ${join(ctx.env.XDG_CONFIG_HOME, 'imp', 'token')} to ${join(ctx.env.XDG_CONFIG_HOME, 'impz', 'token')}, so it stays there: `;

    expect(listed).toStrictEqual({
      stdout: '[]\n',
      stderr: expect.toSatisfy(
        (text: string) => text.startsWith(note) && /EACCES|EPERM/u.test(text),
      ),
      code: 0,
    });

    const leftBehind = await readFile(join(ctx.env.XDG_CONFIG_HOME, 'imp', 'token'), 'utf8');

    expect(leftBehind).toBe('file-token\n');
  },
);

test('#hostFlag names the host in a 401 for a saved token impd refuses', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, { current: null, hosts: { work: { url: ctx.url, token: 'stale' } } });

  const listed = await runCLIInProcess({ args: ['--host', 'work', 'ls'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout: '',
    stderr: `impz: unauthorized: work (${ctx.url}) refused the token; run impz login ${ctx.url} --name work\n`,
    code: 1,
  });
});

test('#hostFlag names the host when impd refuses the saved token on exec’s socket', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, { current: null, hosts: { work: { url: ctx.url, token: 'stale' } } });

  const exec = await runCLIInProcess({
    args: ['--host', 'work', 'exec', 'box', '--', 'true'],
    env: ctx.env,
  });

  expect(exec).toStrictEqual({
    stdout: '',
    stderr: `impz: unauthorized: work (${ctx.url}) refused the token; run impz login ${ctx.url} --name work\n`,
    code: 255,
  });
});

test('#hostFlag sends the saved token over IMP_TOKEN on exec’s socket', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(createImpClient({ url: ctx.url, token: ctx.rootToken }), {
    name: 'box',
    image: 'ubuntu',
  });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);

  // impd runs outer execs only on an agent at 0.18.0 or later, and the stub
  // VMM records an older one
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await startStubExecAgent(paths.vsockSocket, buildStubExecGuest());

  writeHostConfig(ctx.env, {
    current: null,
    hosts: { work: { url: ctx.url, token: ctx.rootToken } },
  });

  const exec = await runCLIInProcess({
    args: ['--host', 'work', 'exec', 'box', '--', 'echo', 'ran'],
    env: { ...ctx.env, IMP_TOKEN: 'ignored' },
  });

  expect(exec).toStrictEqual({
    stdout: 'ran\n',
    stderr: 'impz: note: IMP_TOKEN is ignored; work uses its saved token\n',
    code: 0,
  });
});

test('#hostFlag refuses a flag without a saved host name', async () => {
  const ctx = await setupTest();
  const listed = await runCLIInProcess({ args: ['ls', '--host'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout: '',
    stderr: 'impz: --host needs a saved host name (see impz host ls)\n',
    code: 2,
  });
});

test('#hostFlag leaves --version to print the version with no saved host', async () => {
  const ctx = await setupTest();

  const version: unknown = await runCLIInProcess({
    args: ['--host', 'work', '--version'],
    env: ctx.env,
  });

  expect(version).toStrictEqual({
    stdout: expect.stringMatching(
      /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc(?:\.(?:0|[1-9]\d*))?)?\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('#hostFlag leaves --help to print the help with no saved host', async () => {
  const ctx = await setupTest();
  const help: unknown = await runCLIInProcess({ args: ['--host', 'work', '--help'], env: ctx.env });

  expect(help).toStrictEqual({
    stdout: expect.stringContaining('--host'),
    stderr: '',
    code: 0,
  });
});

test('#exec prints one line, not a stack, when it cannot read config.json', async () => {
  const ctx = await setupTest();

  await mkdir(resolveConfigPath(ctx.env), { recursive: true });

  const exec: unknown = await runCLIInProcess({
    args: ['exec', 'box', '--', 'true'],
    env: ctx.env,
  });

  expect(exec).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(/^impz: [^\n]*EISDIR[^\n]*\n$/u),
    code: 255,
  });
});

test('#host trust sends the key in the file, and prints its issuer and thumbprint', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  await writeFile(join(ctx.directory, 'cobalt.jwk'), JSON.stringify(key));

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', join(ctx.directory, 'cobalt.jwk')],
    env: { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const rows = await ctx.client.hosts.list();

  expect({ result, keys: rows.map((row) => row.keys) }).toStrictEqual({
    result: {
      stdout: expect.stringContaining(`cobalt  ${key.kid}  ${thumbprint}`),
      stderr: `impz: trusting cobalt\n  issuer      ${key.kid}\n  thumbprint  ${thumbprint}\n  compare both with impz host key on that host\n`,
      code: 0,
    },
    keys: [[key]],
  });
});

test('#host trust reads the key from stdin for -', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-'],
    env: { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    stdin: JSON.stringify(key),
  });

  const rows = await ctx.client.hosts.list();

  expect({ code: result.code, issuers: rows.map((row) => row.issuer) }).toStrictEqual({
    code: 0,
    issuers: [key.kid],
  });
});

test('#host trust prints the issuer and thumbprint before the call, with --json too', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const liveOutput = { stdout: '', stderr: '' };
  const seenOnRequest: string[] = [];

  const failing = startStubImpdRelease(ctx.stack, (request) => {
    if (request.url.endsWith('/hosts/trust')) {
      seenOnRequest.push(liveOutput.stderr);

      return Promise.resolve(new Response('unavailable', { status: 503 }));
    }

    return ctx.sendRequest(request);
  });

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-', '--json'],
    env: { ...ctx.env, IMP_URL: failing.url, IMP_TOKEN: ctx.rootToken },
    stdin: JSON.stringify(key),
    liveOutput,
  });

  expect({ stdout: result.stdout, code: result.code, calls: failing.calls }).toStrictEqual({
    stdout: '',
    code: 1,
    calls: ['system/features', 'hosts/trust'],
  });

  expect(seenOnRequest).toStrictEqual([
    expect.stringContaining(`issuer      ${key.kid}\n  thumbprint  ${thumbprint}\n`),
  ]);
});

test('#host trust --url stores the URL and #host trusted prints it', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();
  const env = { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const trust = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-', '--url', 'http://100.64.0.7:7070'],
    env,
    stdin: JSON.stringify(key),
  });

  const trusted = await runCLIInProcess({ args: ['host', 'trusted'], env });

  expect({ code: trust.code, trusted: trusted.stdout }).toStrictEqual({
    code: 0,
    trusted: expect.stringContaining('http://100.64.0.7:7070'),
  });
});

test('#host trust --grants sets isGrantsKept, and #host trusted shows it with and without --json', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();
  const env = { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const trust = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-', '--grants'],
    env,
    stdin: JSON.stringify(key),
  });

  const text = await runCLIInProcess({ args: ['host', 'trusted'], env });
  const json = await runCLIInProcess({ args: ['host', 'trusted', '--json'], env });
  const rows = await ctx.client.hosts.list();

  const shape = z.array(z.object({ isGrantsKept: z.boolean() }));

  expect({
    code: trust.code,
    kept: rows.map((row) => row.isGrantsKept),
    text: text.stdout,
    json: shape.parse(JSON.parse(json.stdout)),
  }).toStrictEqual({
    code: 0,
    kept: [true],
    text: expect.stringMatching(/GRANTS[^\n]*\n[^\n]*\bkept\b/u),
    json: [{ isGrantsKept: true }],
  });
});

test('#host trusted --json fills isGrantsKept as false for an impd that omits it', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFields: { 'hosts/list': ['isGrantsKept'] },
  });

  const json = await runCLIInProcess({
    args: ['host', 'trusted', '--json'],
    env: { ...ctx.env, IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  const shape = z.array(z.object({ isGrantsKept: z.boolean() }));

  expect(shape.parse(JSON.parse(json.stdout))).toStrictEqual([{ isGrantsKept: false }]);
});

test('#host trust without --grants turns isGrantsKept off again', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();
  const env = { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.hosts.trust({ name: 'cobalt', key, isGrantsKept: true });

  await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-'],
    env,
    stdin: JSON.stringify(key),
  });

  const rows = await ctx.client.hosts.list();

  expect(rows.map((row) => row.isGrantsKept)).toStrictEqual([false]);
});

test('#host trust --grants refuses an impd that reports no trustGrants, and sends nothing', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['trustGrants'],
  });

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-', '--grants'],
    env: { ...ctx.env, IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
    stdin: JSON.stringify(buildMockHostKey()),
  });

  const rows = await ctx.client.hosts.list();

  expect({ result, calls: older.calls, rows }).toStrictEqual({
    result: {
      stdout: '',
      stderr:
        'impz: this impd is older than 9.0.0 and would refuse --grants unread and trust the host without it; nothing was changed. Upgrade impd, or use an older imp CLI\n',
      code: 1,
    },
    calls: ['system/features'],
    rows: [],
  });
});

test('#host trust is a usage error without --key', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt'],
    env: { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect({ stdout: result.stdout, code: result.code }).toStrictEqual({ stdout: '', code: 2 });
});

test.each([
  ['text that is not JSON', 'not json', 'stdin is not a JSON key document'],
  [
    'a document with the private d',
    JSON.stringify({ ...buildMockHostKey(), ...Object.fromEntries([['d', 'AAAA']]) }),
    'stdin is not a host key document (',
  ],
])('#host trust refuses %s and sends nothing', async (_label, stdin, message) => {
  const ctx = await setupTest();

  const recording = startStubImpdRelease(ctx.stack, ctx.sendRequest);

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-'],
    env: { ...ctx.env, IMP_URL: recording.url, IMP_TOKEN: ctx.rootToken },
    stdin,
  });

  expect({ result, calls: recording.calls }).toStrictEqual({
    result: { stdout: '', stderr: expect.stringContaining(`impz: ${message}`), code: 2 },
    calls: ['system/features'],
  });
});

test('#host trust refuses a key file it cannot read', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', join(ctx.directory, 'missing.jwk')],
    env: { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringContaining('impz: cannot read the key document'),
    code: 2,
  });
});

test('#host trusted prints the rows, and the rows as JSON with --json', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  await ctx.client.hosts.trust({ name: 'cobalt', key });

  const env = { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const text = await runCLIInProcess({ args: ['host', 'trusted'], env });
  const json = await runCLIInProcess({ args: ['host', 'trusted', '--json'], env });
  const rows = await ctx.client.hosts.list();

  expect({ text, json: z.unknown().parse(JSON.parse(json.stdout)) }).toStrictEqual({
    text: {
      stdout: expect.stringContaining(`cobalt  ${key.kid}  ${rows[0]?.thumbprints[0]}`),
      stderr: '',
      code: 0,
    },
    json: [
      {
        name: 'cobalt',
        issuer: key.kid,
        kind: 'host',
        keys: [key],
        thumbprints: rows[0]?.thumbprints,
        url: null,
        isGrantsKept: false,
        createdAt: rows[0]?.createdAt.toISOString(),
      },
    ],
  });
});

test('#host key prints this host’s key document, and its issuer and thumbprint on stderr', async () => {
  const ctx = await setupTest();
  const own = await ctx.client.hosts.readKey();

  const result = await runCLIInProcess({
    args: ['host', 'key'],
    env: { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect({ result, document: z.unknown().parse(JSON.parse(result.stdout)) }).toStrictEqual({
    result: {
      stdout: expect.any(String),
      stderr: `impz: issuer ${own.issuer}, thumbprint ${own.thumbprint}\n`,
      code: 0,
    },
    document: own.key,
  });
});

test('#host key prints the whole answer with --json', async () => {
  const ctx = await setupTest();
  const own = await ctx.client.hosts.readKey();

  const result = await runCLIInProcess({
    args: ['host', 'key', '--json'],
    env: { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(JSON.parse(result.stdout)).toStrictEqual(own);
});

test('#host untrust removes the host, and answers an unknown name with NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  const env = { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const removed = await runCLIInProcess({ args: ['host', 'untrust', 'cobalt'], env });
  const again = await runCLIInProcess({ args: ['host', 'untrust', 'cobalt'], env });
  const rows = await ctx.client.hosts.list();

  expect({ removed, again, rows }).toStrictEqual({
    removed: { stdout: '', stderr: '', code: 0 },
    again: {
      stdout: '',
      stderr: 'impz: NOT_FOUND: trusted host cobalt not found\n',
      code: 1,
    },
    rows: [],
  });
});

test('#host trust and #host untrust print what impd answered with --json', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();
  const env = { ...ctx.env, IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const trusted = await runCLIInProcess({
    args: ['host', 'trust', 'cobalt', '--key', '-', '--json'],
    env,
    stdin: JSON.stringify(key),
  });

  const rows = await ctx.client.hosts.list();
  const untrusted = await runCLIInProcess({ args: ['host', 'untrust', 'cobalt', '--json'], env });

  expect({
    trusted: z.unknown().parse(JSON.parse(trusted.stdout)),
    untrusted: z.unknown().parse(JSON.parse(untrusted.stdout)),
  }).toStrictEqual({
    trusted: { ...rows[0], createdAt: rows[0]?.createdAt.toISOString() },
    untrusted: {},
  });
});

test.each([
  ['host key', ['host', 'key']],
  ['host trust', ['host', 'trust', 'cobalt', '--key', '-']],
  ['host untrust', ['host', 'untrust', 'cobalt']],
  ['host trusted', ['host', 'trusted']],
])(
  'it makes no call of %s past the feature check on an impd without hostTrust',
  async (_label, args) => {
    const ctx = await setupTest();

    const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
      withoutFeatures: ['hostTrust'],
    });

    const result = await runCLIInProcess({
      args,
      env: { ...ctx.env, IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
      stdin: JSON.stringify(buildMockHostKey()),
    });

    expect({ result, calls: older.calls }).toStrictEqual({
      result: {
        stdout: '',
        stderr: expect.stringMatching(
          /^impz: this impd has no host trust and would [^;]+; nothing was changed\. Upgrade impd/v,
        ),
        code: 1,
      },
      calls: ['system/features'],
    });
  },
);
