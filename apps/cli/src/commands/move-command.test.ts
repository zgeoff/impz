import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { waitForMove } from '@impz/client/internal';
import { createUbuntuImage } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { http } from 'msw';
import invariant from 'tiny-invariant';
import { writeHostConfig } from '../config/read-host-config';
import { buildStubSignals } from '../test-utils/build-stub-signals';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startCli } from '../test-utils/start-cli';
import { runMove } from './move-command';

async function setupTest(
  options: {
    readonly targetEnv?: Readonly<Record<string, string>>;
    readonly sourceBoundaries?: TestImpdOptions['boundaries'];
    readonly targetBoundaries?: TestImpdOptions['boundaries'];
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

    const sendClientRequest = (request: Request) => {
      calls.push(`${host} ${new URL(request.url).pathname.slice('/rpc/'.length)}`);

      return impd.api.app.handle(request);
    };

    const client = createImpClient({
      url: `http://${host}.test`,
      token: 'root-token',
      fetch: sendClientRequest,
    });

    return { harness, client, sendClientRequest, moves: impd.moves };
  };

  // each host reaches the other at its own address
  const source = await startImpd('a', 'http://100.100.0.1:7070', {}, options.sourceBoundaries);

  const target = await startImpd(
    'b',
    'http://100.100.0.2:7070',
    options.targetEnv,
    options.targetBoundaries,
  );

  const sourceMoves = source.moves;
  const targetMoves = target.moves;

  invariant(sourceMoves);
  invariant(targetMoves);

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

  const hints: string[] = [];

  const io = {
    printError: (line: string) => {
      hints.push(line);
    },
    signals: buildStubSignals().signals,
  };

  return {
    calls,

    // what a wait that was cut told the user
    hints,
    io,

    // where the CLI that a test runs reads its saved hosts
    configEnv: { XDG_CONFIG_HOME: configHome },
    sourceHost: source.harness,
    targetHost: target.harness,
    from: source.client,
    to: target.client,

    // serves the source to a CLI in a process of its own, and keeps each call in `calls`
    receiveFromClient: source.sendClientRequest,

    // the source reaches the target's move routes over the tailnet
    receiveFromSource: (request: Request) => targetMoves.respond(request, '100.100.0.1'),

    // the target reaches the source's move routes the same way
    receiveFromTarget: (request: Request) => sourceMoves.respond(request, '100.100.0.2'),
  };
}

test('it moves a stopped imp, and sends it once', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev', waitSeconds: 25 });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const result = await runMove({
    name: 'dev',
    io: ctx.io,
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(result).toStrictEqual({ name: 'dev', movedTo: 'b', left: [] });
  expect(moved.state).toBe('stopped');
  expect(ctx.calls.filter((call) => call === 'a moves/send')).toHaveLength(1);
  expect(ctx.hints).toStrictEqual([]);
});

test.each([
  {
    form: 'JSON',
    flags: [],
    stdout: `${JSON.stringify({
      name: 'dev',
      movedTo: 'laptop',
      left: [
        { what: '1 lease(s)', why: 'only the host that made them can keep them' },
        { what: 'private network lab', why: 'a private network belongs to one host' },
      ],
    })}\n`,
  },
  {
    form: 'sentences',
    flags: ['--human'],
    stdout:
      'dev: moved to laptop\n  left behind: 1 lease(s) (only the host that made them can keep them)\n  left behind: private network lab (a private network belongs to one host)\n',
  },
])(
  'it follows a move to its end, and names the leases and the networks that it left behind, in $form',
  async (row) => {
    const ctx = await setupTest();

    await createUbuntuImage(ctx.sourceHost);
    await createUbuntuImage(ctx.targetHost);

    await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
    await ctx.from.networks.create({ name: 'lab' });
    await ctx.from.networks.join({ network: 'lab', name: 'dev' });
    await ctx.from.leases.acquire({ name: 'dev', label: 'build', ttlSeconds: 900 });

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
      args: ['move', 'dev', 'laptop', '--stop', ...row.flags],
      env: ctx.configEnv,
    });

    const landed = await ctx.to.imps.list();
    const stayed = await ctx.from.imps.list();

    expect(result).toStrictEqual({ stdout: row.stdout, stderr: '', code: 0 });

    expect({ landed: landed.map((imp) => imp.name), stayed }).toStrictEqual({
      landed: ['dev'],
      stayed: [],
    });
  },
);

test('it ends a move whose impz is killed before the target has the imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev', waitSeconds: 25 });

  const killed = Promise.withResolvers<undefined>();

  // the target hears of the move only once impz is dead
  network.use(
    http.all('http://100.100.0.2:7070/move/open', () => killed.promise),
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const front = Bun.serve({ port: 0, fetch: ctx.receiveFromClient });

  onTestFinished(() => front.stop(true));

  writeHostConfig(ctx.configEnv, {
    current: 'box',
    hosts: {
      box: { url: front.url.origin, token: 'root-token' },
      laptop: { url: ctx.targetHost.url, token: 'root-token' },
    },
  });

  const child = startCli({ args: ['move', 'dev', 'laptop'], env: ctx.configEnv });

  // impz has its ticket, and follows it
  await waitFor(
    () => {
      expect(ctx.calls).toContain('a moves/status');
    },
    { timeoutMs: 10_000 },
  );

  const [open] = await ctx.from.moves.list();

  invariant(open, 'the move is open until the target has the imp');

  child.kill('SIGKILL');

  await child.exited;

  killed.resolve(undefined);

  const ended = await waitForMove(ctx.from, open.ticket);
  const landed = await ctx.to.imps.get({ name: 'dev' });
  const stayed = await ctx.from.imps.list();

  expect({
    signal: child.signalCode,
    phase: ended.phase,
    why: ended.why,
    state: landed.state,
    stayed,
  }).toStrictEqual({
    signal: 'SIGKILL',
    phase: 'removed',
    why: null,
    state: 'stopped',
    stayed: [],
  });
});

test('it leaves the move under way on Ctrl-C, and says how to find the imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev', waitSeconds: 25 });

  const asked = Promise.withResolvers<undefined>();

  // the target asks for the imp, and the source never answers
  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/move/accept', () => {
      asked.resolve(undefined);

      return new Promise<Response>(() => {});
    }),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  writeHostConfig(ctx.configEnv, {
    current: null,
    hosts: {
      box: { url: ctx.sourceHost.url, token: 'root-token' },
      laptop: { url: ctx.targetHost.url, token: 'root-token' },
    },
  });

  const signals = buildStubSignals();

  const moving = runCLIInProcess({
    args: ['--host', 'box', 'move', 'dev', 'laptop'],
    env: ctx.configEnv,
    signals: signals.signals,
  });

  await asked.promise;

  await waitFor(() => {
    expect(signals.listening()).toStrictEqual(['SIGINT']);
  });

  signals.send('SIGINT');

  const result = await moving;
  const open = await ctx.from.moves.list();

  expect({ result, open: open.map((move) => [move.imp.name, move.isOpen]) }).toStrictEqual({
    result: {
      stdout: '',
      stderr:
        'impz: the wait ended but the move goes on; run impz --host box explain dev, or impz --host laptop explain dev once it is there\n',
      code: 130,
    },
    open: [['dev', true]],
  });
});

test('it fails with the reason of a move that ended after the send had answered', async () => {
  const space = { usedBytes: 1024, availableBytes: 2 ** 40 };

  const ctx = await setupTest({
    targetBoundaries: { readDiskSpace: () => Promise.resolve({ ...space }) },
  });

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev', waitSeconds: 25 });

  // the target fills up once it has said that it would take the imp
  network.use(
    http.all('http://100.100.0.2:7070/move/open', () => {
      space.availableBytes = 0;
    }),
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
  );

  const moving = runMove({
    io: ctx.io,
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
  });

  await expect(moving).rejects.toMatchObject({ name: 'RefusedError', code: 'DISK_FULL' });

  const imp = await ctx.from.imps.get({ name: 'dev' });

  expect({ state: imp.state, hints: ctx.hints }).toStrictEqual({ state: 'stopped', hints: [] });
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
    io: ctx.io,
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(result).toStrictEqual({ name: 'dev', movedTo: 'b', left: [] });
  expect(moved.state).toBe('stopped');
  expect(notices).toStrictEqual(['forced', 'asked']);

  expect(
    ctx.calls.filter((call) => call === 'a imps/stop' || call === 'a moves/send'),
  ).toStrictEqual(['a moves/send']);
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
    stdout: '{"name":"dev","movedTo":"laptop","left":[]}\n',
    stderr: '',
    code: 0,
  });

  expect(landed.map((imp) => [imp.name, imp.state])).toStrictEqual([['dev', 'stopped']]);
  expect(notices).toStrictEqual(['forced', 'asked']);
});

test('it refuses a move to a target that has IMP_MOVE_SETS off before --stop stops the imp', async () => {
  const ctx = await setupTest({ targetEnv: { IMP_MOVE_SETS: 'false' } });

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  network.use(http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)));

  const moving = runMove({
    name: 'dev',
    io: ctx.io,
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
  });

  await expect(moving).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const imp = await ctx.from.imps.get({ name: 'dev' });

  expect(imp.state).toBe('running');
});

test('it aborts the open move of an imp by the name of the imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev', waitSeconds: 25 });

  const asked = Promise.withResolvers<void>();

  // the target asks for the imp, and the source never answers
  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => {
      if (new URL(info.request.url).pathname === '/move/accept') {
        asked.resolve();

        return new Promise<Response>(() => {});
      }

      return ctx.receiveFromTarget(info.request);
    }),
  );

  const run = {
    name: 'dev',
    io: ctx.io,
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    stop: false,
  };

  const moving = toSettledResult(runMove({ ...run, mode: 'move' }));

  await asked.promise;

  const result = await runMove({ ...run, mode: 'abort' });
  const moved = await moving;
  const imp = await ctx.from.imps.get({ name: 'dev' });

  expect({ result, moved: moved.status, state: imp.state }).toStrictEqual({
    result: { name: 'dev', movedTo: null, left: [] },
    moved: 'rejected',
    state: 'stopped',
  });
});

test('it refuses to abort the move of an imp that the host lacks', async () => {
  const ctx = await setupTest();

  const aborting = runMove({
    name: 'dev',
    io: ctx.io,
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'abort',
    stop: false,
  });

  await expect(aborting).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it reports that an abort leaves the imp here when no move is underway', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });

  const result = await runMove({
    name: 'dev',
    io: ctx.io,
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'abort',
    stop: false,
  });

  expect(result).toStrictEqual({ name: 'dev', movedTo: null, left: [] });
});

test.each([
  { form: 'one line of JSON', flags: [], stdout: '{"name":"dev","movedTo":null,"left":[]}\n' },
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
  { form: 'one line of JSON', flags: [], stdout: '{"name":"dev","movedTo":"laptop","left":[]}\n' },
  { form: 'a sentence', flags: ['--human'], stdout: 'dev: moved to laptop\n' },
])('it prints a move as $form for the flags $flags', async (row) => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev', waitSeconds: 25 });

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
