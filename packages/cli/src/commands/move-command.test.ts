import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { buildStubImpdReleaseFetch, createUbuntuImage } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { HttpResponse, http } from 'msw';
import { UsageError } from '../cli/usage-error';
import { writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startWarmMoveHosts } from '../test-utils/start-warm-move-hosts';
import { runMove } from './move-command';

async function setupTest(
  options: {
    readonly env?: Readonly<Record<string, string>>;
    readonly sourceEnv?: Readonly<Record<string, string>>;
  } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const calls: string[] = [];

  const startImpd = async (
    host: string,
    peerUrl: string,
    hostEnv: Readonly<Record<string, string>> = {},
  ) => {
    const dataDir = await mkdtemp(join(tmpdir(), `cli-move-${host}-`));

    stack.defer(() => rm(dataDir, { recursive: true, force: true }));

    const harness = await startTestImpd(stack, {
      dataDir,
      rootToken: 'root-token',

      // a move needs a tailnet address for the target
      env: { IMP_PEER_URL: peerUrl, ...options.env, ...hostEnv },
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

    return {
      harness,
      client,
      advance: harness.advance,
      moves: impd.moves,
      respond: (request: Request) => impd.api.app.handle(request),
    };
  };

  // a move over a set has each host reach the other at its own address
  const source = await startImpd('a', 'http://100.100.0.1:7070', options.sourceEnv);
  const target = await startImpd('b', 'http://100.100.0.2:7070');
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
    handleOnTarget: target.respond,

    // time passes on both hosts, as a request that the source signed is checked by its age
    advanceTarget: (durationMs: number) => {
      source.advance(durationMs);
      target.advance(durationMs);
    },

    // the source reaches the target's move routes over the tailnet
    receiveFromSource: (request: Request) => target.moves.respond(request, '100.100.0.1'),

    // the target reaches the source's set repository the same way
    receiveFromTarget: (request: Request) => source.moves.respond(request, '100.100.0.2'),
  };
}

test('it prepares on the source, takes a ticket from the target, then sends', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)));

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(print).toHaveBeenCalledExactlyOnceWith('dev: moved to b');
  expect(moved.state).toBe('stopped');

  expect(
    ctx.calls.filter((call) =>
      ['a moves/prepare', 'b moves/receive', 'a moves/send'].includes(call),
    ),
  ).toStrictEqual(['a moves/prepare', 'b moves/receive', 'a moves/send']);
});

test('it draws the send’s progress on a terminal and ends the line', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)));

  const print = mock<(line: string) => void>();
  const write = mock<(text: string) => void>();

  // a clock past the redraw interval at every read, so each poll draws
  const clock = { nowMs: 0 };

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: true, write },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => (clock.nowMs += 300),
  });

  const lines = write.mock.calls.map(([text]) => text);

  expect(lines.at(-1)).toBe('\n');
  expect(lines.slice(0, -1)).not.toBeEmpty();

  // the source's count starts over once the send is done; the line keeps
  // the bytes it showed
  const percents = lines
    .slice(0, -1)
    .map((line) => Number(/(?<percent>\d+)%/u.exec(line)?.groups?.['percent']));

  expect(percents).toStrictEqual(percents.toSorted((left, right) => left - right));
  expect(percents.at(-1)).toBeGreaterThan(0);

  expect(lines.slice(0, -1)).toSatisfyAll(
    (line: string) =>
      line.startsWith('\r') &&
      line.endsWith('\u001B[K') &&
      /^impz move: \d+% \d+(?:\.\d)? [KMG]?i?B of \d+(?:\.\d)? [KMG]?i?B$/u.test(line.slice(1, -3)),
  );
});

test('it moves an imp that holds leases for --stop, which ends them as impz stop does', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.leases.acquire({ name: 'dev', label: 'ci', ttlSeconds: 600 });

  const held = await ctx.from.leases.list({ name: 'dev' });

  network.use(http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)));

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: true,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });
  const leases = await ctx.to.leases.list({ name: 'dev' });

  expect(print).toHaveBeenCalledExactlyOnceWith('dev: moved to b');
  expect(held).toHaveLength(1);
  expect(moved.state).toBe('stopped');
  expect(leases).toBeEmpty();
});

test('it refuses to move a sleeping imp with its memory when the target’s data dir differs', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.sleep({ name: 'dev' });

  const print = mock<(line: string) => void>();

  // two impds in one process never share a data dir, so the source's
  // check of the target's facts refuses the warm move it would make
  expect(
    runMove({
      name: 'dev',
      from: ctx.from,
      to: ctx.to,
      typedHost: 'a',
      fromHost: 'a',
      toHost: 'b',
      mode: 'move',
      stop: false,
      output: { isTTY: false, write: () => {} },
      print,
      wait: () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
      now: () => 0,
    }),
  ).rejects.toThrow(
    /^dev cannot move with its memory: IMP_DATA_DIR differs \(\S+cli-move-a-\S+ here, \S+cli-move-b-\S+ there\)/u,
  );
});

test('it prepares a sleeping imp without facts when the target is an older impd with none to give', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.sleep({ name: 'dev' });

  // an impd from before warm moves (0.38.0) has no moves.facts
  const older = buildStubImpdReleaseFetch(ctx.handleOnTarget, {
    withoutProcedures: ['moves/facts'],
  });

  const to = createImpClient({ url: 'http://b.test', token: 'root-token', fetch: older.fetch });

  expect(
    runMove({
      name: 'dev',
      from: ctx.from,
      to,
      typedHost: 'a',
      fromHost: 'a',
      toHost: 'b',
      mode: 'move',
      stop: false,
      output: { isTTY: false, write: () => {} },
      print: () => {},
      wait: () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
      now: () => 0,
    }),
  ).rejects.toThrow(/^dev cannot move with its memory: the target does not say what it can load/u);
});

test('it moves a sleeping imp with its memory and says it moved asleep', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = await startWarmMoveHosts(stack);

  await hosts.from.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.from.imps.sleep({ name: 'dev' });

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: hosts.from,
    to: hosts.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await hosts.to.imps.get({ name: 'dev' });

  expect(print).toHaveBeenCalledExactlyOnceWith('dev: moved to b, asleep with its memory');
  expect(moved.state).toBe('sleeping');
});

test('it takes the source’s mark off when the target refuses the ticket', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });
  await ctx.to.imps.create({ name: 'dev' });

  const print = mock<(line: string) => void>();

  const moving = runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  expect(moving).rejects.toThrow('this host has an imp named dev');

  const status = await ctx.from.moves.status({ name: 'dev' });

  expect(status.state).toBeNull();
});

test('it points at --resume when the target’s commit window ended before the commit', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });

  // the commit window is 24 hours from the receipt, and the commit lands a
  // second past it
  network.use(
    http.post('http://100.100.0.2:7070/move/receive', async (info) => {
      const response = await ctx.receiveFromSource(info.request);

      if (info.request.headers.get('x-imp-move-finish') === '1') {
        ctx.advanceTarget(24 * 60 * 60 * 1000 + 1000);
      }

      return response;
    }),
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
  );

  const print = mock<(line: string) => void>();

  expect(
    runMove({
      name: 'dev',
      from: ctx.from,
      to: ctx.to,
      typedHost: 'a',
      fromHost: 'a',
      toHost: 'b',
      mode: 'move',
      stop: false,
      output: { isTTY: false, write: () => {} },
      print,
      wait: () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
      now: () => 0,
    }),
  ).rejects.toThrowWithMessage(
    Error,
    'dev: the move failed: commit: the target answered 410 the commit window ended; reissue the ticket; run impz move dev b --resume, or --abort',
  );
});

test('it points at --abort when the network to the target is down', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(http.all('http://100.100.0.2:7070/*', () => HttpResponse.error()));

  const print = mock<(line: string) => void>();

  expect(
    runMove({
      name: 'dev',
      from: ctx.from,
      to: ctx.to,
      typedHost: 'a',
      fromHost: 'a',
      toHost: 'b',
      mode: 'move',
      stop: false,
      output: { isTTY: false, write: () => {} },
      print,
      wait: () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
      now: () => 0,
    }),
  ).rejects.toThrowWithMessage(
    Error,
    'dev: the move failed: the target did not confirm the abort (Failed to fetch); run impz move dev <host> --abort; the imp stays marked here: run impz move dev b --abort once b answers',
  );
});

test('it commits a verified move with a fresh ticket from the target on --resume after the commit window ended', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });

  // the first commit lands a second past the 24-hour commit window, so the
  // target holds a verified copy
  network.use(
    http.post('http://100.100.0.2:7070/move/receive', async (info) => {
      const response = await ctx.receiveFromSource(info.request);

      if (info.request.headers.get('x-imp-move-finish') === '1') {
        ctx.advanceTarget(24 * 60 * 60 * 1000 + 1000);
      }

      return response;
    }),
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
  );

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  }).catch(() => {
    // the first run fails at the commit, as arranged
  });

  print.mockClear();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'resume',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(print).toHaveBeenCalledExactlyOnceWith('dev: moved to b');
  expect(moved.name).toBe('dev');
});

test('it moves an imp of a project, named by its project and name', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.sourceHost.imps.createImp({
    name: 'pr-52',
    image: await ctx.sourceHost.images.resolveImage('ubuntu'),
    project: 'forge',
  });

  await ctx.from.imps.stop({ name: 'forge/pr-52' });

  network.use(http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)));

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'forge/pr-52',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await ctx.to.imps.get({ name: 'forge/pr-52' });

  expect(print).toHaveBeenCalledExactlyOnceWith('forge/pr-52: moved to b');
  expect(moved.name).toBe('pr-52');
});

test('it moves an imp of a project to a target that holds a namesake with no project', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({
    name: 'pr-52',
    image: await ctx.sourceHost.images.resolveImage('ubuntu'),
    project: 'forge',
  });

  await ctx.to.imps.create({ name: 'pr-52' });
  await ctx.from.imps.stop({ name: 'forge/pr-52' });

  network.use(http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)));

  await runMove({
    name: 'forge/pr-52',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print: () => {},
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await ctx.to.imps.get({ name: 'forge/pr-52' });

  expect(moved.name).toBe('pr-52');
});

test('it resumes the move of an imp of a project, named by its ID', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  const created = await ctx.sourceHost.imps.createImp({
    name: 'pr-52',
    image: await ctx.sourceHost.images.resolveImage('ubuntu'),
    project: 'forge',
  });

  await ctx.from.imps.stop({ name: 'forge/pr-52' });

  // the first commit lands a second past the 24-hour commit window, so the
  // target holds a verified copy
  network.use(
    http.post('http://100.100.0.2:7070/move/receive', async (info) => {
      const response = await ctx.receiveFromSource(info.request);

      if (info.request.headers.get('x-imp-move-finish') === '1') {
        ctx.advanceTarget(24 * 60 * 60 * 1000 + 1000);
      }

      return response;
    }),
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
  );

  const print = mock<(line: string) => void>();

  const run = (mode: 'move' | 'resume', name: string) =>
    runMove({
      name,
      from: ctx.from,
      to: ctx.to,
      typedHost: 'a',
      fromHost: 'a',
      toHost: 'b',
      mode,
      stop: false,
      output: { isTTY: false, write: () => {} },
      print,
      wait: () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
      now: () => 0,
    });

  await run('move', 'forge/pr-52').catch(() => {
    // the first run fails at the commit, as arranged
  });

  print.mockClear();

  await run('resume', created.id);

  const moved = await ctx.to.imps.get({ name: 'forge/pr-52' });

  expect(print).toHaveBeenCalledExactlyOnceWith(`${created.id}: moved to b`);
  expect(moved.name).toBe('pr-52');
});

test('it says the move is complete when an abort finds the target committed it', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(
    http.post(
      'http://100.100.0.2:7070/move/commit',
      async (info) => {
        await ctx.receiveFromSource(info.request);

        return HttpResponse.error();
      },
      { once: true },
    ),
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
  );

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  }).catch(() => {
    // the first run fails at the commit, as arranged
  });

  print.mockClear();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'abort',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  expect(print).toHaveBeenCalledExactlyOnceWith(
    'dev: b had committed it already; the move is complete',
  );
});

test('it says an abort leaves the imp here when no move is underway', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'abort',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  expect(print).toHaveBeenCalledExactlyOnceWith('dev: move aborted; it stays here');
});

test('it refuses --resume of an imp with no verified move', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.sourceHost);

  await ctx.from.imps.create({ name: 'dev' });

  const print = mock<(line: string) => void>();

  expect(
    runMove({
      name: 'dev',
      from: ctx.from,
      to: ctx.to,
      typedHost: 'a',
      fromHost: 'a',
      toHost: 'b',
      mode: 'resume',
      stop: false,
      output: { isTTY: false, write: () => {} },
      print,
      wait: () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
      now: () => 0,
    }),
  ).rejects.toThrowWithMessage(
    UsageError,
    'dev has no verified move to resume (state: none); run impz move again',
  );
});

test('it refuses --resume together with --abort', async () => {
  const result = await runCLIInProcess({
    args: ['move', 'dev', 'b', '--resume', '--abort'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --resume and --abort do not go together\n',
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

  const result = await runCLIInProcess({ args: ['move', 'dev', 'laptop'], env: ctx.configEnv });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: box and laptop must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n  impz host key | impz --host laptop host trust box --key -\n',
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
    args: ['move', 'dev', 'laptop'],
    env: { ...ctx.configEnv, IMP_URL: ctx.sourceHost.url, IMP_TOKEN: 'root-token' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: note: IMP_TOKEN is ignored; laptop uses its saved token\nimpz: this host and laptop must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n  impz host key | impz --host laptop host trust <a name for this host> --key -\n',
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
      args: ['move', 'dev', 'laptop'],
      env: { ...ctx.configEnv, ...row.env },
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: `${row.note}impz: box and laptop must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n  impz host key | impz --host laptop host trust box --key -\n`,
      code: 2,
    });
  },
);

test('it moves a stopped imp with one send call when both hosts take moves over sets', async () => {
  const ctx = await setupTest({ env: { IMP_MOVE_SETS: 'true' } });

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const print = mock<(line: string) => void>();

  await runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print,
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  const moved = await ctx.to.imps.get({ name: 'dev' });

  expect(print).toHaveBeenCalledExactlyOnceWith('dev: moved to b');
  expect(moved.state).toBe('stopped');
  expect(ctx.calls.filter((call) => call.startsWith('a moves/'))).toStrictEqual(['a moves/send']);
});

test('it takes the one send call when only the source takes moves over sets, and the target refuses it', async () => {
  const ctx = await setupTest({ sourceEnv: { IMP_MOVE_SETS: 'true' } });

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.stop({ name: 'dev' });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const moving = runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print: () => {},
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  expect(moving).rejects.toThrow();

  await Promise.allSettled([moving]);

  expect(ctx.calls.filter((call) => call.startsWith('a moves/'))).toStrictEqual(['a moves/send']);
});

test('it takes the one send call for a sleeping imp when the source takes moves over sets', async () => {
  const ctx = await setupTest({ sourceEnv: { IMP_MOVE_SETS: 'true' } });

  await createUbuntuImage(ctx.sourceHost);
  await createUbuntuImage(ctx.targetHost);

  await ctx.sourceHost.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.from.imps.sleep({ name: 'dev' });

  network.use(
    http.all('http://100.100.0.2:7070/*', (info) => ctx.receiveFromSource(info.request)),
    http.all('http://100.100.0.1:7070/*', (info) => ctx.receiveFromTarget(info.request)),
  );

  const moving = runMove({
    name: 'dev',
    from: ctx.from,
    to: ctx.to,
    typedHost: 'a',
    fromHost: 'a',
    toHost: 'b',
    mode: 'move',
    stop: false,
    output: { isTTY: false, write: () => {} },
    print: () => {},
    wait: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    now: () => 0,
  });

  expect(moving).rejects.toThrow();

  await Promise.allSettled([moving]);

  expect(ctx.calls.filter((call) => call.startsWith('a moves/'))).toStrictEqual(['a moves/send']);
});
