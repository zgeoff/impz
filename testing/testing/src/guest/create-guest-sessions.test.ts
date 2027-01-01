import { expect, jest, onTestFinished, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { Socket } from 'node:net';
import { create } from '@bufbuild/protobuf';
import {
  FRAME_TYPES,
  RequestSchema,
  StartedSchema,
  buildFrameDecoder,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { pick } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { startTestImpd } from '../start-test-impd';
import type { TestExec, TestExecHandler } from '../types';
import { createGuestSessions } from './create-guest-sessions';

// How the stand-in's sessions differ from an exec for the handler that plays the program. What a
// client sees of them is in the daemon's guest-session-contract.ts, which a real VM runs too.
async function setupTest() {
  const runs: TestExec[] = [];
  const handler: { current: TestExecHandler } = { current: () => ({ code: 0 }) };

  const impd = await startTestImpd({
    guest: {
      exec: (run) => {
        runs.push(run);

        return handler.current(run);
      },
    },
  });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  return { impd, runs, handler };
}

test('it tells the handler which session it runs in', async () => {
  const ctx = await setupTest();
  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await exec.exit;

  await ctx.impd.client.run('box', ['true']);

  expect(ctx.runs.map((run) => run.session)).toStrictEqual(['main', null]);
});

test('it runs the handler on while no client is attached, through a sleep and a wake', async () => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await exec.started;

  await ctx.impd.client.imps.sleep({ name: 'box', waitSeconds: 25 });
  await ctx.impd.client.imps.wake({ name: 'box', waitSeconds: 25 });

  expect(ctx.runs[0]?.closed.aborted).toBeFalse();
});

test.each([
  {
    name: 'stop',
    end: (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      ctx.impd.client.imps.stop({ name: 'box', waitSeconds: 25 }),
  },
  {
    name: 'remove',
    end: (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      ctx.impd.client.imps.remove({ name: 'box', waitSeconds: 25 }),
  },
])('it aborts the session’s closed signal on a $name of its imp', async (row) => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await exec.started;

  await row.end(ctx);

  expect(ctx.runs[0]?.closed.aborted).toBeTrue();
});

test('it kills a program that ignores the hangup of a kill after 2 s', async () => {
  const ctx = await setupTest();

  const signals: number[] = [];

  ctx.handler.current = async (run) => {
    run.onSignal((signal) => {
      signals.push(signal);
    });

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await exec.started;

  jest.useFakeTimers();

  try {
    await ctx.impd.client.sessions.kill({ name: 'box', session: 'main' });

    jest.advanceTimersByTime(1999);

    const before = {
      signals: [...signals],
      closed: ctx.runs[0]?.closed.aborted,
      exit: Bun.peek.status(exec.exit),
    };

    jest.advanceTimersByTime(1);

    expect({ before, closed: ctx.runs[0]?.closed.aborted }).toStrictEqual({
      before: { signals: [1], closed: false, exit: 'pending' },
      closed: true,
    });
  } finally {
    jest.useRealTimers();
  }

  const exit = await exec.exit;

  expect({ signals, signal: exit.signal }).toStrictEqual({ signals: [1], signal: 'SIGKILL' });
});

test('it fails a session with no handler, as it fails an exec', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await expect(exec.started).rejects.toThrow('pass guest.exec to startTestImpd');
});

test('it ends the session with exit 1 when its handler throws, and fails impd.stop with the error', async () => {
  const impd = await startTestImpd({
    guest: {
      exec: () => {
        throw new Error('the oven is cold');
      },
    },
  });

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await impd.client.openExec('box', ['bake'], { tty: true, session: 'main' });
  const exit = await exec.exit;

  expect(exit.code).toBe(1);

  await expect(impd.stop()).rejects.toThrow('the oven is cold');
});

test('it drops the attached client with no exit when the handler drops, and keeps the session', async () => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await exec.started;

  ctx.runs[0]?.drop();

  await expect(exec.exit).rejects.toThrow();

  await waitFor(async () => {
    const listed = await ctx.impd.client.sessions.list({ name: 'box' });

    expect(listed).toMatchObject([{ name: 'main', state: 'running', attached: false }]);
  });
});

test('it detaches a client that falls 2 MiB behind the output, and keeps the session', async () => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    run.stdout.write(new Uint8Array(2 * 1024 * 1024 + 1));

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await expect(exec.exit).rejects.toThrow('detached from the session (slow)');

  const listed = await ctx.impd.client.sessions.list({ name: 'box' });

  expect(listed.map((session) => pick(session, ['name', 'state', 'attached']))).toStrictEqual([
    { name: 'main', state: 'running', attached: false },
  ]);
});

test('it keeps a client that is just 2 MiB behind the output', async () => {
  const ctx = await setupTest();

  ctx.handler.current = (run) => {
    run.stdout.write(new Uint8Array(1024 * 1024));
    run.stdout.write(new Uint8Array(1024 * 1024));

    return { code: 4 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });
  const exit = await exec.exit;

  expect(exit).toStrictEqual({ code: 4, signal: null, offset: 2 * 1024 * 1024 });
});

test('it keeps a new session of a name when the killed one before it exits late', async () => {
  const ctx = await setupTest();

  const leave = Promise.withResolvers<void>();

  ctx.handler.current = async (run) => {
    run.onSignal(() => {});

    await leave.promise;

    return { code: 9 };
  };

  const old = await ctx.impd.client.openExec('box', ['old'], { tty: true, session: 'main' });

  await old.started;

  jest.useFakeTimers();

  try {
    await ctx.impd.client.sessions.kill({ name: 'box', session: 'main' });

    ctx.handler.current = async (run) => {
      await once(run.closed, 'abort');

      return { code: 0 };
    };

    const fresh = await ctx.impd.client.openExec('box', ['fresh'], { tty: true, session: 'main' });

    await fresh.started;

    const timers = jest.getTimerCount();

    leave.resolve();

    const exit = await old.exit;

    expect({ code: exit.code, cleared: timers - jest.getTimerCount() }).toStrictEqual({
      code: 9,
      cleared: 1,
    });

    jest.advanceTimersByTime(2000);
  } finally {
    jest.useRealTimers();
  }

  const listed = await ctx.impd.client.sessions.list({ name: 'box' });

  expect(listed).toMatchObject([{ name: 'main', argv: ['fresh'], state: 'running' }]);
});

test('it names the newest run of a name as the previous one when an older run exits later', async () => {
  const ctx = await setupTest();

  const leave = Promise.withResolvers<void>();

  ctx.handler.current = async (run) => {
    run.onSignal(() => {});

    await leave.promise;

    return { code: 9 };
  };

  const old = await ctx.impd.client.openExec('box', ['old'], { tty: true, session: 'main' });

  await old.started;

  await ctx.impd.client.sessions.kill({ name: 'box', session: 'main' });

  ctx.handler.current = () => ({ code: 5 });

  const fresh = await ctx.impd.client.openExec('box', ['fresh'], { tty: true, session: 'main' });

  await fresh.exit;

  leave.resolve();

  await old.exit;

  const attach = await ctx.impd.client.openAttach('box', 'main');

  await expect(attach.started).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: { previous: { exitCode: 5 } },
  });
});

test('it aborts the closed signal of a killed session that still handles its hangup on a stop of its imp', async () => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    run.onSignal(() => {});

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await exec.started;

  await ctx.impd.client.sessions.kill({ name: 'box', session: 'main' });
  await ctx.impd.client.imps.stop({ name: 'box', waitSeconds: 25 });

  expect(ctx.runs[0]?.closed.aborted).toBeTrue();
});

test('it drops what no tap read of a logged session after 5 s, so a late tap learns of the gap', async () => {
  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const sessions = createGuestSessions({
    imp: 'box',
    handler: (run) => {
      run.stdout.write(new Uint8Array(300_000));

      return { code: 0 };
    },
    readBootId: () => 'boot-1',
    allocatePid: () => 101,
    reportError: () => {},
  });

  const viewer = new Socket();
  const tap = new Socket();

  const sent: Uint8Array[] = [];

  spyOn(viewer, 'write').mockReturnValue(true);

  spyOn(tap, 'write').mockImplementation((bytes) => {
    sent.push(new Uint8Array(Buffer.from(bytes)));

    return true;
  });

  sessions.open(
    viewer,
    create(RequestSchema, { op: 'exec', session: 'main', argv: ['sh'], tty: true, log: true }),
  );

  viewer.destroy();

  await once(viewer, 'close');

  jest.advanceTimersByTime(5000);
  sessions.open(tap, create(RequestSchema, { op: 'session.tap', session: 'main' }));

  const [first] = buildFrameDecoder().push(Buffer.concat(sent));

  invariant(first?.type === FRAME_TYPES.started);

  const started = decodeMessageFrame(StartedSchema, first);

  expect(started.output).toMatchObject({ bufferStart: 37_856, end: 300_000 });
});

test('it keeps the exit for the next attach when the client leaves as the program ends', async () => {
  const leave = Promise.withResolvers<void>();

  const sessions = createGuestSessions({
    imp: 'box',
    handler: async () => {
      await leave.promise;

      return { code: 6 };
    },
    readBootId: () => 'boot-1',
    allocatePid: () => 101,
    reportError: () => {},
  });

  const viewer = new Socket();

  spyOn(viewer, 'write').mockReturnValue(true);

  sessions.open(
    viewer,
    create(RequestSchema, { op: 'exec', session: 'main', argv: ['sh'], tty: true }),
  );

  // the socket takes no more, and the guest hears of its close only later
  viewer.end();
  leave.resolve();

  await waitFor(() => {
    expect(sessions.list()).toMatchObject([{ name: 'main', state: 'exited', exit: { code: 6 } }]);
  });
});
