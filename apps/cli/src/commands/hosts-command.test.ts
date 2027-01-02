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
  createImage,
  readVmIdentity,
  startStubImpdRelease,
  writeVmIdentity,
} from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { probeUpdateReadOnly } from '@impz/shared/test-utils/probe-update-read-only';
import { updateReadOnly } from '@impz/shared/test-utils/update-read-only';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createStubShell } from '@impz/testing/stand-in/vm/create-stub-shell';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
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

  const startHost = async () => {
    const rootToken = faker.string.alphanumeric(32);

    const harness = await startTestImpd(stack, { rootToken });

    const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

    return {
      rootToken,
      db: harness.db,
      dataDir: harness.dataDir,
      url: harness.url,
      sendRequest,
      client: createImpClient({ url: 'http://impd.test', token: rootToken, fetch: sendRequest }),
    };
  };

  return { env, directory, stack, startHost };
}

test('#login saves the host as current when impd accepts the token', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const login = await runCLIInProcess({
    args: ['login', host.url, '--name', 'home', '--human'],
    env: ctx.env,
    stdin: `${host.rootToken}\n`,
  });

  expect(login).toStrictEqual({
    stdout: `logged in to ${host.url} as home, now the current host\n`,
    stderr: '',
    code: 0,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({
    current: 'home',
    hosts: { home: { url: host.url, token: host.rootToken } },
  });
});

test('#login refuses a URL that is not http(s) and saves nothing', async () => {
  const ctx = await setupTest();

  const login = await runCLIInProcess({
    args: ['login', 'ftp://imp.example', '--human'],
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

  const listed = await runCLIInProcess({ args: ['hosts', 'list', '--human'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout: '   NAME  URL                   TOKEN\n*  home  https://home.example  saved\n',
    stderr: '',
    code: 0,
  });
});

test('#hosts list prints the saved hosts as one line of JSON, without their tokens', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'home',
    hosts: { home: { url: 'https://home.example', token: 'login-token' } },
  });

  const listed = await runCLIInProcess({ args: ['hosts', 'list'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout: '[{"name":"home","url":"https://home.example","current":true,"hasToken":true}]\n',
    stderr: '',
    code: 0,
  });
});

test('#login saves nothing when impd refuses the token', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const login = await runCLIInProcess({
    args: ['login', host.url, '--human'],
    env: ctx.env,
    stdin: 'wrong\n',
  });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: `impz: ${host.url} refused the token; nothing saved\n`,
    code: 1,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({ current: null, hosts: {} });
});

test('#login saves nothing when the token is empty', async () => {
  const ctx = await setupTest();

  const login = await runCLIInProcess({
    args: ['login', 'http://127.0.0.1:1', '--human'],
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
    args: ['login', 'http://127.0.0.1:1', '--human'],
    env: ctx.env,
    stdin: 'login-token\n',
  });

  expect(login).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^impz: cannot check the token with http:\/\/127\.0\.0\.1:1: .+; nothing saved\n$/u,
    ),
    code: 3,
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
    stdout: '{"current":"imp","url":"http://imp.example:7070"}\n',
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
    args: ['login', 'http://127.0.0.1:1', '--human'],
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

test('#hosts use makes a saved host current', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'home',
    hosts: {
      home: { url: 'https://home.example', token: 'home-token' },
      work: { url: 'https://work.example', token: 'work-token' },
    },
  });

  const used = await runCLIInProcess({ args: ['hosts', 'use', 'work'], env: ctx.env });

  expect(used).toStrictEqual({ stdout: '{"current":"work"}\n', stderr: '', code: 0 });
  expect(readHostConfig(ctx.env).current).toBe('work');
});

test('#hosts use refuses a host it has not saved', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'home',
    hosts: { home: { url: 'https://home.example', token: 'home-token' } },
  });

  const used = await runCLIInProcess({ args: ['hosts', 'use', 'nope', '--human'], env: ctx.env });

  expect(used).toStrictEqual({
    stdout: '',
    stderr: 'impz: no saved host nope (see impz hosts list)\n',
    code: 2,
  });

  expect(readHostConfig(ctx.env).current).toBe('home');
});

test('#hosts remove forgets the current host and clears current', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.env, {
    current: 'work',
    hosts: {
      home: { url: 'https://home.example', token: 'home-token' },
      work: { url: 'https://work.example', token: 'work-token' },
    },
  });

  const removed = await runCLIInProcess({ args: ['hosts', 'remove', 'work'], env: ctx.env });

  expect(removed).toStrictEqual({
    stdout: '{"removed":"work","current":null}\n',
    stderr: '',
    code: 0,
  });

  expect(readHostConfig(ctx.env)).toStrictEqual({
    current: null,
    hosts: { home: { url: 'https://home.example', token: 'home-token' } },
  });
});

test('#hostFlag sends the saved token over IMP_TOKEN, with a note', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  writeHostConfig(ctx.env, {
    current: null,
    hosts: { work: { url: host.url, token: host.rootToken } },
  });

  const listed = await runCLIInProcess({
    args: ['--host', 'work', 'list'],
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
    const host = await ctx.startHost();

    writeHostConfig(ctx.env, {
      current: null,
      hosts: { work: { url: host.url, token: host.rootToken } },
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
      args: ['--host', 'work', 'list'],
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
  const host = await ctx.startHost();

  writeHostConfig(ctx.env, { current: null, hosts: { work: { url: host.url, token: 'stale' } } });

  const listed = await runCLIInProcess({
    args: ['--host', 'work', 'list', '--human'],
    env: ctx.env,
  });

  expect(listed).toStrictEqual({
    stdout: '',
    stderr: `impz: unauthorized: work (${host.url}) refused the token; run impz login ${host.url} --name work\n`,
    code: 1,
  });
});

test('#hostFlag names the host when impd refuses the saved token on exec’s socket', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  writeHostConfig(ctx.env, { current: null, hosts: { work: { url: host.url, token: 'stale' } } });

  const exec = await runCLIInProcess({
    args: ['--host', 'work', 'exec', 'box', '--', 'true'],
    env: ctx.env,
  });

  expect(exec).toStrictEqual({
    stdout: '',
    stderr: `impz: unauthorized: work (${host.url}) refused the token; run impz login ${host.url} --name work\n`,
    code: 255,
  });
});

test('#hostFlag sends the saved token over IMP_TOKEN on exec’s socket', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(host.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(host.db, image);

  const imp = await createReadyImp(createImpClient({ url: host.url, token: host.rootToken }), {
    name: 'box',
    image: 'ubuntu',
  });

  const paths = buildTestVmPaths(host.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);

  // impd runs outer execs only on an agent at 0.18.0 or later, and the stub
  // VMM records an older one
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await startTestGuest(paths.vsockSocket, { exec: createStubShell().exec });

  writeHostConfig(ctx.env, {
    current: null,
    hosts: { work: { url: host.url, token: host.rootToken } },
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
  const listed = await runCLIInProcess({ args: ['list', '--host', '--human'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout: '',
    stderr: 'impz: --host needs a saved host name (see impz hosts list)\n',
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

test('#hosts trust sends the key in the file, and prints its issuer and thumbprint', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  await writeFile(
    join(ctx.directory, 'cobalt.json'),
    JSON.stringify({ issuer: key.kid, thumbprint, key }),
  );

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', join(ctx.directory, 'cobalt.json'), '--human'],
    env: { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken },
  });

  const rows = await host.client.hosts.listTrusted();

  expect({ result, keys: rows.map((row) => row.keys) }).toStrictEqual({
    result: {
      stdout: expect.stringContaining(`cobalt  ${key.kid}  ${thumbprint}`),
      stderr: `impz: trusting cobalt\n  issuer      ${key.kid}\n  thumbprint  ${thumbprint}\n  compare both with impz hosts read-key on that host\n`,
      code: 0,
    },
    keys: [[key]],
  });
});

test('#hosts trust reads the key from stdin for -', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-', '--human'],
    env: { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken },
    stdin: JSON.stringify({ issuer: key.kid, thumbprint, key }),
  });

  const rows = await host.client.hosts.listTrusted();

  expect({ code: result.code, issuers: rows.map((row) => row.issuer) }).toStrictEqual({
    code: 0,
    issuers: [key.kid],
  });
});

test('#hosts trust prints the issuer and thumbprint before the call, without --human too', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const liveOutput = { stdout: '', stderr: '' };
  const seenOnRequest: string[] = [];

  const failing = startStubImpdRelease(ctx.stack, (request) => {
    if (request.url.endsWith('/hosts/trust')) {
      seenOnRequest.push(liveOutput.stderr);

      return Promise.resolve(new Response('unavailable', { status: 503 }));
    }

    return host.sendRequest(request);
  });

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-'],
    env: { ...ctx.env, IMP_URL: failing.url, IMP_TOKEN: host.rootToken },
    stdin: JSON.stringify({ issuer: key.kid, thumbprint, key }),
    liveOutput,
  });

  expect({ stdout: result.stdout, code: result.code, calls: failing.calls }).toStrictEqual({
    stdout: '',
    code: 3,
    calls: ['system/features', 'hosts/trust'],
  });

  expect(seenOnRequest).toStrictEqual([
    expect.stringContaining(`issuer      ${key.kid}\n  thumbprint  ${thumbprint}\n`),
  ]);
});

test('#hosts trust --url stores the URL and #hosts list-trusted prints it', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const env = { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken };

  const trust = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-', '--url', 'http://100.64.0.7:7070', '--human'],
    env,
    stdin: JSON.stringify({ issuer: key.kid, thumbprint, key }),
  });

  const trusted = await runCLIInProcess({ args: ['hosts', 'list-trusted', '--human'], env });

  expect({ code: trust.code, trusted: trusted.stdout }).toStrictEqual({
    code: 0,
    trusted: expect.stringContaining('http://100.64.0.7:7070'),
  });
});

test('#hosts trust --grants sets isGrantsKept, and #hosts list-trusted shows it with and without --human', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const env = { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken };

  const trust = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-', '--grants', '--human'],
    env,
    stdin: JSON.stringify({ issuer: key.kid, thumbprint, key }),
  });

  const text = await runCLIInProcess({ args: ['hosts', 'list-trusted', '--human'], env });
  const json = await runCLIInProcess({ args: ['hosts', 'list-trusted'], env });
  const rows = await host.client.hosts.listTrusted();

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

test('#hosts list-trusted fills isGrantsKept as false for an impd that omits it', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  await host.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  const older = startStubImpdRelease(ctx.stack, host.sendRequest, {
    withoutFields: { 'hosts/listTrusted': ['isGrantsKept'] },
  });

  const json = await runCLIInProcess({
    args: ['hosts', 'list-trusted'],
    env: { ...ctx.env, IMP_URL: older.url, IMP_TOKEN: host.rootToken },
  });

  const shape = z.array(z.object({ isGrantsKept: z.boolean() }));

  expect(shape.parse(JSON.parse(json.stdout))).toStrictEqual([{ isGrantsKept: false }]);
});

test('#hosts trust without --grants turns isGrantsKept off again', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const env = { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken };

  await host.client.hosts.trust({ name: 'cobalt', key, isGrantsKept: true });

  await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-', '--human'],
    env,
    stdin: JSON.stringify({ issuer: key.kid, thumbprint, key }),
  });

  const rows = await host.client.hosts.listTrusted();

  expect(rows.map((row) => row.isGrantsKept)).toStrictEqual([false]);
});

test('#hosts trust --grants refuses an impd that reports no trustGrants, and sends nothing', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const older = startStubImpdRelease(ctx.stack, host.sendRequest, {
    withoutFeatures: ['trustGrants'],
  });

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-', '--grants', '--human'],
    env: { ...ctx.env, IMP_URL: older.url, IMP_TOKEN: host.rootToken },
    stdin: JSON.stringify({ issuer: key.kid, thumbprint: 'a'.repeat(43), key }),
  });

  const rows = await host.client.hosts.listTrusted();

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

test('#hosts trust is a usage error without --key', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--human'],
    env: { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken },
  });

  expect({ stdout: result.stdout, code: result.code }).toStrictEqual({ stdout: '', code: 2 });
});

test.each([
  ['text that is not JSON', 'not json', 'stdin is not a JSON key document'],
  [
    'a document with the private d',
    JSON.stringify({
      issuer: `host:${'0'.repeat(32)}`,
      thumbprint: 'a'.repeat(43),
      key: { ...buildMockHostKey(), ...Object.fromEntries([['d', 'AAAA']]) },
    }),
    'stdin is not a host key document (',
  ],
  [
    'a bare key with no issuer or thumbprint',
    JSON.stringify(buildMockHostKey()),
    'stdin is not a host key document (',
  ],
])('#hosts trust refuses %s and sends nothing', async (_label, stdin, message) => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const recording = startStubImpdRelease(ctx.stack, host.sendRequest);

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-', '--human'],
    env: { ...ctx.env, IMP_URL: recording.url, IMP_TOKEN: host.rootToken },
    stdin,
  });

  expect({ result, calls: recording.calls }).toStrictEqual({
    result: { stdout: '', stderr: expect.stringContaining(`impz: ${message}`), code: 2 },
    calls: ['system/features'],
  });
});

test('#hosts trust refuses a key file it cannot read', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const result = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', join(ctx.directory, 'missing.jwk'), '--human'],
    env: { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringContaining('impz: cannot read the key document'),
    code: 2,
  });
});

test('#hosts list-trusted prints the rows as JSON, and as a table with --human', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  await host.client.hosts.trust({ name: 'cobalt', key });

  const env = { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken };

  const text = await runCLIInProcess({ args: ['hosts', 'list-trusted', '--human'], env });
  const json = await runCLIInProcess({ args: ['hosts', 'list-trusted'], env });
  const rows = await host.client.hosts.listTrusted();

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

test('#hosts read-key --human prints this host’s issuer and thumbprint', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();
  const own = await host.client.hosts.readKey();

  const result = await runCLIInProcess({
    args: ['hosts', 'read-key', '--human'],
    env: { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: `issuer      ${own.issuer}\nthumbprint  ${own.thumbprint}\n`,
    stderr: '',
    code: 0,
  });
});

test('#hosts read-key prints the whole key document as JSON', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();
  const own = await host.client.hosts.readKey();

  const result = await runCLIInProcess({
    args: ['hosts', 'read-key'],
    env: { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken },
  });

  expect({ result, document: z.unknown().parse(JSON.parse(result.stdout)) }).toStrictEqual({
    result: { stdout: expect.any(String), stderr: '', code: 0 },
    document: own,
  });
});

test('#hosts untrust removes the host, and answers an unknown name with NOT_FOUND', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  await host.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  const env = { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken };

  const removed = await runCLIInProcess({ args: ['hosts', 'untrust', 'cobalt', '--human'], env });
  const again = await runCLIInProcess({ args: ['hosts', 'untrust', 'cobalt', '--human'], env });
  const rows = await host.client.hosts.listTrusted();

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

test('#hosts trust and #hosts untrust print what impd answered by default', async () => {
  const ctx = await setupTest();
  const host = await ctx.startHost();

  const key = buildMockHostKey();

  const thumbprint = await readHostKeyThumbprint(key);

  const env = { ...ctx.env, IMP_URL: host.url, IMP_TOKEN: host.rootToken };

  const trusted = await runCLIInProcess({
    args: ['hosts', 'trust', 'cobalt', '--key', '-'],
    env,
    stdin: JSON.stringify({ issuer: key.kid, thumbprint, key }),
  });

  const rows = await host.client.hosts.listTrusted();
  const untrusted = await runCLIInProcess({ args: ['hosts', 'untrust', 'cobalt'], env });

  expect({
    trusted: z.unknown().parse(JSON.parse(trusted.stdout)),
    untrusted: z.unknown().parse(JSON.parse(untrusted.stdout)),
  }).toStrictEqual({
    trusted: { ...rows[0], createdAt: rows[0]?.createdAt.toISOString() },
    untrusted: {},
  });
});

test.each([
  ['hosts read-key', ['hosts', 'read-key', '--human']],
  ['hosts trust', ['hosts', 'trust', 'cobalt', '--key', '-', '--human']],
  ['hosts untrust', ['hosts', 'untrust', 'cobalt', '--human']],
  ['hosts list-trusted', ['hosts', 'list-trusted', '--human']],
])(
  'it makes no call of %s past the feature check on an impd without hostTrust',
  async (_label, args) => {
    const ctx = await setupTest();
    const host = await ctx.startHost();

    const key = buildMockHostKey();

    const older = startStubImpdRelease(ctx.stack, host.sendRequest, {
      withoutFeatures: ['hostTrust'],
    });

    const result = await runCLIInProcess({
      args,
      env: { ...ctx.env, IMP_URL: older.url, IMP_TOKEN: host.rootToken },
      stdin: JSON.stringify({ issuer: key.kid, thumbprint: 'a'.repeat(43), key }),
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
