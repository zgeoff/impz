import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { buildStubImpdReleaseFetch, createUbuntuImage } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { http } from 'msw';
import { UsageError } from '../cli/usage-error';
import { writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { runMove } from './move-command';

async function setupTest(
  options: {
    readonly sourceEnv?: Readonly<Record<string, string>>;
    readonly targetEnv?: Readonly<Record<string, string>>;
    readonly sourceBoundaries?: TestImpdOptions['boundaries'];
  } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const calls: string[] = [];

  const startImpd = async (
    host: string,
    peerUrl: string,
    hostEnv: Readonly<Record<string, string>> = {},
    boundaries?: TestImpdOptions['boundaries'],
  ) => {
    const dataDir = await mkdtemp(join(tmpdir(), `cli-move-${host}-`));

    stack.defer(() => rm(dataDir, { recursive: true, force: true }));

    const harness = await startTestImpd(stack, {
      dataDir,
      rootToken: 'root-token',
      ...(boundaries !== undefined && { boundaries }),

      // a move needs a tailnet address for the target
      env: { IMP_PEER_URL: peerUrl, ...hostEnv },
    });

    const impd = harness.impd;
    const respond = (request: Request) => impd.api.app.handle(request);

    const sendClientRequest = (request: Request) => {
      calls.push(`${host} ${new URL(request.url).pathname.slice('/rpc/'.length)}`);

      return respond(request);
    };

    const client = createImpClient({
      url: `http://${host}.test`,
      token: 'root-token',
      fetch: sendClientRequest,
    });

    return { harness, client, moves: impd.moves, respond };
  };

  // a move over a set has each host reach the other at its own address
  const source = await startImpd(
    'a',
    'http://100.100.0.1:7070',
    options.sourceEnv,
    options.sourceBoundaries,
  );

  const target = await startImpd('b', 'http://100.100.0.2:7070', options.targetEnv);
  const configHome = await mkdtemp(join(tmpdir(), 'cli-move-config-'));

  stack.defer(() => rm(configHome, { recursive: true, force: true }));

  // each host trusts the other, as a move needs
  const sourceKey = await source.client.hosts.readKey();
  const targetKey = await target.client.hosts.readKey();

  await source.client.hosts.trust({
    name: 'b',
    key: targetKey.key,
    url: 'http://100.100.0.2:7070',
  });

  await target.client.hosts.trust({
    name: 'a',
    key: sourceKey.key,
    url: 'http://100.100.0.1:7070',
  });

  return {
    calls,

    // where the CLI that a test runs reads its saved hosts
    configEnv: { XDG_CONFIG_HOME: configHome },
    sourceHost: source.harness,
    targetHost: target.harness,
    from: source.client,
    to: target.client,
    handleOnSource: source.respond,
    handleOnTarget: target.respond,

    // the source reaches the target's move routes over the tailnet
    receiveFromSource: (request: Request) => target.moves.respond(request, '100.100.0.1'),

    // the target reaches the source's set repository the same way
    receiveFromTarget: (request: Request) => source.moves.respond(request, '100.100.0.2'),
  };
}

test('it moves a stopped imp with the one send call', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const result = await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(result).toStrictEqual({ name: 'dev', movedTo: 'b' });
  expect(moved.state).toBe('stopped');
  expect(ctx.calls.filter((call) => call.startsWith('a moves/'))).toStrictEqual(['a moves/send']);
});

test('it forces a stop before moving a running imp over a set with --stop', async () => {
  const notices: string[] = [];

  const ctx = await setupTest({
    sourceBoundaries: {
      stopParts: [
        {
          name: 'approval',
          hooks: {
            beforeStop: (_imp, notice) => {
              notices.push(notice.how);

              return Promise.resolve(new Error('Work is active.'));
            },
          },
        },
      ],
    },
  });

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const result = await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(result).toStrictEqual({ name: 'dev', movedTo: 'b' });
  expect(moved.state).toBe('stopped');
  expect(notices).toStrictEqual(['forced', 'asked']);

  expect(
    ctx.calls.filter((call) => call === 'a imps/stop' || call.startsWith('a moves/')),
  ).toStrictEqual(['a imps/stop', 'a moves/send']);
});

test('it forces a stop in a typed impz move --stop and lands the imp stopped', async () => {
  const notices: string[] = [];

  const ctx = await setupTest({
    sourceBoundaries: {
      stopParts: [
        {
          name: 'approval',
          hooks: {
            beforeStop: (_imp, notice) => {
              notices.push(notice.how);

              return Promise.resolve(new Error('Work is active.'));
            },
          },
        },
      ],
    },
  });

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  writeHostConfig(ctx.configEnv, {
    current: 'box',
    hosts: {
      box: { url: ctx.sourceHost.url, token: 'root-token' },
      laptop: { url: ctx.targetHost.url, token: 'root-token' },
    },
  });

  const result = await runCLIInProcess({
    args: ['move', 'dev', 'laptop', '--stop'],
    env: ctx.configEnv,
  });

  const landed = await ctx.to.imps.list();

  expect(result).toStrictEqual({
    stdout: '{"name":"dev","movedTo":"laptop"}\n',
    stderr: '',
    code: 0,
  });

  expect(landed.map((imp) => [imp.name, imp.state])).toStrictEqual([['dev', 'stopped']]);
  expect(notices).toStrictEqual(['forced', 'asked']);
});

test('it refuses a move from a source whose impd takes no moves over sets, naming the upgrade, and changes nothing', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev' });

  const older = buildStubImpdReleaseFetch(ctx.handleOnSource, { withoutFeatures: ['moveSets'] });

  const moving = runMove({
    name: 'dev',
    from: createImpClient({ url: 'http://a.test', token: 'root-token', fetch: older.fetch }),
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
  });

  await expect(moving).rejects.toThrowWithMessage(
    UsageError,
    "a does not take moves over sets: upgrade its impd, and b's, to the same release before a move; nothing was changed",
  );

  const imp = await ctx.from.imps.get({ name: 'dev' });

  expect({
    calls: older.calls.filter((call) => call.startsWith('moves/') || call === 'imps/stop'),
    state: imp.state,
  }).toStrictEqual({ calls: [], state: 'stopped' });
});

test('it moves only the imp that --stop stopped, when another imp takes its name before the send', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  const original = await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  // between the stop and the send, the imp goes and another takes its name
  const from = {
    ...ctx.from,
    imps: {
      ...ctx.from.imps,
      stop: async (input: Parameters<typeof ctx.from.imps.stop>[0]) => {
        const stopped = await ctx.from.imps.stop(input);

        await ctx.from.imps.remove({ name: original.id });
        await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

        return stopped;
      },
    },
  };

  const moving = runMove({
    name: 'dev',
    from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
  });

  await expect(moving).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const kept = await ctx.from.imps.get({ name: 'dev' });
  const onTarget = await ctx.to.imps.list();

  expect({ isNewImp: kept.id !== original.id, onTarget }).toStrictEqual({
    isNewImp: true,
    onTarget: [],
  });
});

test.each([
  {
    row: 'whose impd takes no moves over sets, naming the upgrade',
    env: {},
    withoutFeatures: ['moveSets'],
    message:
      "b does not take moves over sets: upgrade its impd, and a's, to the same release before a move; nothing was changed",
  },
  {
    row: 'that has IMP_MOVE_SETS off',
    env: { IMP_MOVE_SETS: 'false' },
    withoutFeatures: [],
    message: 'b has IMP_MOVE_SETS off: turn it on there before a move; nothing was changed',
  },
])('it refuses a move to a target $row before --stop stops the imp', async (row) => {
  const ctx = await setupTest({ targetEnv: row.env });

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  const target = buildStubImpdReleaseFetch(ctx.handleOnTarget, {
    withoutFeatures: row.withoutFeatures,
  });

  const moving = runMove({
    name: 'dev',
    from: ctx.from,
    to: createImpClient({ url: 'http://b.test', token: 'root-token', fetch: target.fetch }),
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
  });

  await expect(moving).rejects.toThrowWithMessage(UsageError, row.message);

  const imp = await ctx.from.imps.get({ name: 'dev' });

  expect({
    calls: ctx.calls.filter((call) => call === 'a imps/stop' || call.startsWith('a moves/')),
    state: imp.state,
  }).toStrictEqual({ calls: [], state: 'running' });
});

test('it refuses a move from a source that has IMP_MOVE_SETS off', async () => {
  const ctx = await setupTest({ sourceEnv: { IMP_MOVE_SETS: 'false' } });

  const moving = runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
  });

  await expect(moving).rejects.toThrowWithMessage(
    UsageError,
    'a has IMP_MOVE_SETS off: turn it on there before a move; nothing was changed',
  );
});

test('it reports that an abort leaves the imp here when no move is underway', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  const result = await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'abort',
    stop: false,
  });

  expect(result).toStrictEqual({ name: 'dev', movedTo: null });
});

test.each([
  { form: 'one line of JSON', flags: [], stdout: '{"name":"dev","movedTo":null}\n' },
  { form: 'a sentence', flags: ['--human'], stdout: 'dev: move aborted; it stays here\n' },
])('it prints an abort as $form for the flags $flags', async (row) => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  writeHostConfig(ctx.configEnv, {
    current: 'box',
    hosts: {
      box: { url: ctx.sourceHost.url, token: 'root-token' },
      laptop: { url: ctx.targetHost.url, token: 'root-token' },
    },
  });

  const result = await runCLIInProcess({
    args: ['move', 'dev', 'laptop', '--abort', ...row.flags],
    env: ctx.configEnv,
  });

  expect(result).toStrictEqual({ stdout: row.stdout, stderr: '', code: 0 });
});

test.each([
  { form: 'one line of JSON', flags: [], stdout: '{"name":"dev","movedTo":"laptop"}\n' },
  { form: 'a sentence', flags: ['--human'], stdout: 'dev: moved to laptop\n' },
])('it prints a move as $form for the flags $flags', async (row) => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  writeHostConfig(ctx.configEnv, {
    current: 'box',
    hosts: {
      box: { url: ctx.sourceHost.url, token: 'root-token' },
      laptop: { url: ctx.targetHost.url, token: 'root-token' },
    },
  });

  const result = await runCLIInProcess({
    args: ['move', 'dev', 'laptop', ...row.flags],
    env: ctx.configEnv,
  });

  expect(result).toStrictEqual({ stdout: row.stdout, stderr: '', code: 0 });
});

test('it refuses --resume, which a move over a set has no use for', async () => {
  const result = await runCLIInProcess({
    args: ['move', 'dev', 'b', '--resume', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: unknown flag --resume for move (see --help)\n',
    code: 2,
  });
});

test('it prints a source command with no --host, and the saved current host as the name to trust, when no --host was typed', async () => {
  const ctx = await setupTest();

  await ctx.to.hosts.untrust({ name: 'a' });

  writeHostConfig(ctx.configEnv, {
    current: 'box',
    hosts: {
      box: { url: ctx.sourceHost.url, token: 'root-token' },
      laptop: { url: ctx.targetHost.url, token: 'root-token' },
    },
  });

  const result = await runCLIInProcess({
    args: ['move', 'dev', 'laptop', '--human'],
    env: ctx.configEnv,
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: box and laptop must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n  impz hosts read-key | impz --host laptop hosts trust box --key -\n',
    code: 2,
  });
});

test('it prints trust commands with no --host for a source reached through IMP_URL', async () => {
  const ctx = await setupTest();

  await ctx.to.hosts.untrust({ name: 'a' });

  writeHostConfig(ctx.configEnv, {
    current: null,
    hosts: { laptop: { url: ctx.targetHost.url, token: 'root-token' } },
  });

  const result = await runCLIInProcess({
    args: ['move', 'dev', 'laptop', '--human'],
    env: { ...ctx.configEnv, IMP_URL: ctx.sourceHost.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: note: IMP_TOKEN is ignored; laptop uses its saved token\nimpz: this host and laptop must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n  impz hosts read-key | impz --host laptop hosts trust <a name for this host> --key -\n',
    code: 2,
  });
});

test.each([
  {
    row: 'IMP_TOKEN',
    env: { IMP_TOKEN: 'root-token' },
    note: 'impz: note: IMP_TOKEN is ignored; laptop uses its saved token\n',
  },
  { row: 'IMP_HOST', env: { IMP_HOST: 'box' }, note: '' },
])(
  'it prints a source command with no --host when a saved current host is set beside $row',
  async (row) => {
    const ctx = await setupTest();

    await ctx.to.hosts.untrust({ name: 'a' });

    writeHostConfig(ctx.configEnv, {
      current: 'box',
      hosts: {
        box: { url: ctx.sourceHost.url, token: 'root-token' },
        laptop: { url: ctx.targetHost.url, token: 'root-token' },
      },
    });

    const result = await runCLIInProcess({
      args: ['move', 'dev', 'laptop', '--human'],
      env: { ...ctx.configEnv, ...row.env },
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: `${row.note}impz: box and laptop must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n  impz hosts read-key | impz --host laptop hosts trust box --key -\n`,
      code: 2,
    });
  },
);
