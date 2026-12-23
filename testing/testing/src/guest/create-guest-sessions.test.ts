import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { waitFor } from '@zgeoff/testing';
import { startTestImpd } from '../start-test-impd';
import type { TestExec, TestExecHandler } from '../types';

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
  await impd.client.imps.create({ name: 'box', image: 'ubuntu' });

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

  await ctx.impd.client.imps.sleep({ name: 'box' });
  await ctx.impd.client.imps.wake({ name: 'box' });

  expect(ctx.runs[0]?.closed.aborted).toBeFalse();
});

test.each(['stop', 'destroy'] as const)(
  'it aborts the session’s closed signal on a %s of its imp',
  async (call) => {
    const ctx = await setupTest();

    ctx.handler.current = async (run) => {
      await once(run.closed, 'abort');

      return { code: 0 };
    };

    const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

    await exec.started;

    await ctx.impd.client.imps[call]({ name: 'box' });

    expect(ctx.runs[0]?.closed.aborted).toBeTrue();
  },
);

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

  await ctx.impd.client.sessions.kill({ name: 'box', session: 'main' });

  const exit = await exec.exit;

  expect({ signals, signal: exit.signal }).toStrictEqual({ signals: [1], signal: 'SIGKILL' });
});

test('it fails a session with no handler, as it fails an exec', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');
  await impd.client.imps.create({ name: 'box', image: 'ubuntu' });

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
  await impd.client.imps.create({ name: 'box', image: 'ubuntu' });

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
