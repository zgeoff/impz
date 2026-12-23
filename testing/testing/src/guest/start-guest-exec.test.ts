import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { openReverseForward } from '@impz/client';
import type { ExecHandle } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { waitFor } from '@zgeoff/testing';
import { startTestImpd } from '../start-test-impd';
import { TEST_TOKEN } from '../test-token';
import type { TestExec, TestExecHandler } from '../types';

// an impd whose guest runs the handler, and every exec the handler was given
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

  return { impd, runs, handler };
}

test('it answers the first exec after a create with what the handler writes and returns', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = (run) => {
    run.stdout.write(`ran ${run.argv.join(' ')}`);
    run.stderr.write(new TextEncoder().encode('warned'));

    return { code: 3 };
  };

  const result = await ctx.impd.client.run('box', ['make', 'all']);

  expect(result).toMatchObject({
    code: 3,
    signal: null,
    stdout: new TextEncoder().encode('ran make all'),
    stderr: new TextEncoder().encode('warned'),
  });
});

test('it hands the handler what the client asked for', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  await ctx.impd.client.run('box', ['env'], {
    env: { GREETING: 'a=b' },
    cwd: '/srv',
    killGraceMs: 60_000,
    dropSysAdmin: true,
  });

  expect(ctx.runs[0]).toMatchObject({
    imp: 'box',
    argv: ['env'],
    env: { GREETING: 'a=b' },
    cwd: '/srv',
    user: null,
    tty: false,
    size: null,
    dropSysAdmin: true,
    killGraceMs: 60_000,
  });
});

test.each([
  { killGraceMs: 5000, isGroupKill: true },
  { killGraceMs: undefined, isGroupKill: false },
])('it starts with groupKill $isGroupKill for a grace of $killGraceMs ms', async (row) => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await ctx.impd.client.openExec('box', ['true'], {
    ...(row.killGraceMs !== undefined && { killGraceMs: row.killGraceMs }),
  });

  const started = await exec.started;

  expect(started.groupKill).toBe(row.isGroupKill);
});

test('it streams what the client writes to the handler, ending at its EOF', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = async (run) => {
    const input = await new Response(run.stdin).text();

    run.stdout.write(input.toUpperCase());

    return { code: 0 };
  };

  const result = await ctx.impd.client.run('box', ['shout'], { stdin: 'quiet' });

  expect(new TextDecoder().decode(result.stdout)).toBe('QUIET');
});

test('it gives a terminal its size, its resizes and one output', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const sizes: unknown[] = [];

  ctx.handler.current = async (run) => {
    run.onResize((size) => {
      sizes.push(size);
    });

    run.stderr.write('both');

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, cols: 100, rows: 30 });

  const reader = exec.stdout.getReader();

  const first = await reader.read();

  exec.resize(120, 40);

  await waitFor(() => {
    expect(sizes).toStrictEqual([{ cols: 120, rows: 40 }]);
  });

  expect(ctx.runs[0]?.size).toStrictEqual({ cols: 100, rows: 30 });
  expect(first.value).toStrictEqual(new TextEncoder().encode('both'));
});

test('it gives each signal to the handler, which decides the exit', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = (run) =>
    new Promise((resolve) => {
      run.stdout.write('ready');

      run.onSignal((signal) => {
        resolve({ code: 0, signal });
      });
    });

  const exec = await ctx.impd.client.openExec('box', ['serve']);

  await exec.stdout.getReader().read();

  exec.sendSignal('SIGTERM');

  const exit = await exec.exit;

  expect(exit).toMatchObject({ code: null, signal: 'SIGTERM' });
});

test('it ends the exec with no exit when the handler drops it', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = (run) => {
    run.drop();

    return { code: 0 };
  };

  await expect(ctx.impd.client.run('box', ['die'])).rejects.toMatchObject({
    code: 'EXEC_ERROR',
    message: 'the agent connection closed before the process exited',
  });
});

test('it aborts closed when the client closes its connection', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sleep']);

  await exec.started;

  exec.close();

  await waitFor(() => {
    expect(ctx.runs[0]?.closed.aborted).toBeTrue();
  });
});

test.each([
  {
    name: 'sleeps',
    end: (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      ctx.impd.client.imps.sleep({ name: 'box' }),
  },
  {
    name: 'stops',
    end: (ctx: Awaited<ReturnType<typeof setupTest>>) => ctx.impd.client.imps.stop({ name: 'box' }),
  },
  {
    name: 'is destroyed',
    end: (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      ctx.impd.client.imps.destroy({ name: 'box' }),
  },
])('it ends a running exec when its imp $name', async (row) => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const exec = await ctx.impd.client.openExec('box', ['sleep']);

  await exec.started;

  await row.end(ctx);

  await expect(exec.exit).rejects.toBeInstanceOf(Error);

  expect(ctx.runs[0]?.closed.aborted).toBeTrue();
});

test.each(['sleep', 'stop'] as const)('it runs an exec after a %s', async (ending) => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  await ctx.impd.client.imps[ending]({ name: 'box' });

  const result = await ctx.impd.client.run('box', ['true']);
  const imp = await ctx.impd.client.imps.get({ name: 'box' });

  expect(result.code).toBe(0);
  expect(imp.state).toBe('running');
});

test('it runs an exec in a fork, which the handler sees by the fork’s name', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  await ctx.impd.client.imps.fork({ source: 'box', name: 'copy' });

  const result = await ctx.impd.client.run('copy', ['true']);

  expect(result.code).toBe(0);
  expect(ctx.runs.map((run) => run.imp)).toStrictEqual(['copy']);
});

test('it relays a reverse forward through the guest that startGuest returns with guest set', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const guest = await ctx.impd.startGuest('box');

  const forward = openReverseForward({
    baseUrl: ctx.impd.url,
    token: TEST_TOKEN,
    name: 'box',
    guest: { network: 'tcp', port: 4000 },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: (accept) => {
      const relay = accept({
        onData: () => {
          relay.send(new TextEncoder().encode('pong'));
        },
        onEof: () => {},
        onClose: () => {},
      });
    },
  });

  onTestFinished(forward.stop);

  await forward.listening;

  const stream = await guest.connect(4000);

  const reply = Promise.withResolvers<string>();

  stream.once('data', (data: Uint8Array) => {
    reply.resolve(new TextDecoder().decode(data));
  });

  stream.write('ping');

  await expect(reply.promise).resolves.toBe('pong');
});

test('it fails an exec that names a session', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await ctx.impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await expect(exec.started).rejects.toThrow('the test guest has no sessions');
});

test('it fails an exec and says to pass guest.exec when the test gave no handler', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  await expect(impd.client.run('box', ['true'])).rejects.toThrow('pass guest.exec');
});

test('it ends the exec with no exit when the handler throws, and stop rejects with the error', async () => {
  const impd = await startTestImpd({
    guest: {
      exec: () => {
        throw new Error('broken handler');
      },
    },
  });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  await expect(impd.client.run('box', ['true'])).rejects.toMatchObject({
    code: 'EXEC_ERROR',
    message: 'the agent connection closed before the process exited',
  });

  await expect(impd.stop()).rejects.toThrow('broken handler');
});

test.each([
  {
    name: 'after it drops the exec',
    handler: (run: TestExec) => {
      run.drop();
      throw new Error('broken handler');
    },
  },
  {
    name: 'in its cleanup once closed aborts',
    handler: async (run: TestExec) => {
      await once(run.closed, 'abort');

      throw new Error('broken handler');
    },
  },
])('it rejects stop with what a handler throws $name', async (row) => {
  const ctx = await setupTest();

  ctx.handler.current = row.handler;

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await ctx.impd.client.openExec('box', ['true']);

  await waitFor(() => {
    expect(ctx.runs).toHaveLength(1);
  });

  exec.close();

  await waitFor(() => {
    expect(ctx.runs[0]?.closed.aborted).toBeTrue();
  });

  await expect(ctx.impd.stop()).rejects.toThrow('broken handler');
});

test('it stops cleanly when the end of an exec rejects a wait on closed', async () => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    await once(new EventTarget(), 'never', { signal: run.closed });

    return { code: 0 };
  };

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await ctx.impd.client.openExec('box', ['sleep']);

  await exec.started;

  await expect(ctx.impd.stop()).toResolve();
});

test('it gives a signal once to a listener that a listener adds', async () => {
  const ctx = await setupTest();

  const added: number[] = [];

  ctx.handler.current = (run) =>
    new Promise((resolve) => {
      run.onSignal(() => {
        run.onSignal((signal) => {
          added.push(signal);
        });

        // a later turn, after every listener of this signal ran
        queueMicrotask(() => {
          resolve({ code: 0 });
        });
      });

      run.stdout.write('ready');
    });

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const exec = await ctx.impd.client.openExec('box', ['serve']);

  await exec.stdout.getReader().read();

  exec.sendSignal('SIGTERM');

  await exec.exit;

  expect(added).toStrictEqual([15]);
});

test('it stops while a handler never settles', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.handler.current = () => new Promise(() => {});

  const exec: ExecHandle = await ctx.impd.client.openExec('box', ['hang']);

  await exec.started;

  await ctx.impd.stop();

  expect(ctx.runs[0]?.closed.aborted).toBeTrue();
});

test.each([
  { label: 'with a handler', options: { guest: { exec: () => ({ code: 0 }) } } },
  { label: 'with no handler', options: {} },
])('it refuses a file write and names the guest, $label', async (row) => {
  const impd = await startTestImpd(row.options);

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  await expect(
    impd.client.files.write({ name: 'box', path: 'note.txt', content: 'hi' }),
  ).rejects.toThrow('the test guest holds no files');
});
