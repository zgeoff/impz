import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openExecStream } from '@impz/daemon/host/vm/agent-client/exec-stream';
import type { AgentExecRequest } from '@impz/daemon/host/vm/agent-client/exec-stream';
import { dialStubAgent } from '@impz/daemon/test-utils/vm/dial-stub-agent';
import { waitFor } from '@zgeoff/testing';
import { createStubShell } from './create-stub-shell';
import { startTestGuest } from './start-test-guest';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = mkdtempSync(join(tmpdir(), 'imp-stub-shell-'));

  stack.defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const vsockPath = join(directory, 'vsock.sock');
  const waited = Promise.withResolvers<void>();
  const waits: number[] = [];

  const shell = createStubShell({
    wait: (durationMs) => {
      waits.push(durationMs);

      return waited.promise;
    },
  });

  await startTestGuest(vsockPath, { exec: shell.exec, stack });

  const open = async (request: Partial<AgentExecRequest> & Pick<AgentExecRequest, 'argv'>) => {
    const stream = await openExecStream(dialStubAgent(vsockPath), { tty: false, ...request });

    stack.defer(() => {
      stream.close();
    });

    return stream;
  };

  return { shell, waited, waits, open };
}

test('it prints what cat reads until its stdin ends', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['cat'] });

  stream.writeStdin(new TextEncoder().encode('hi'));
  stream.closeStdin();

  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('hi') },
    { type: 'exit', code: 0, signal: 0 },
  ]);

  expect(ctx.shell.input).toStrictEqual(['hi']);
});

test('it runs a command that a shell line holds as it runs an argv', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['/bin/sh', '-c', 'echo one two'] });
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('one two\n') },
    { type: 'exit', code: 0, signal: 0 },
  ]);

  expect(ctx.shell.requests.map((run) => run.argv)).toStrictEqual([
    ['/bin/sh', '-c', 'echo one two'],
  ]);
});

test('it prints on both streams and exits with 3 for fail', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['fail'] });
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('partial') },
    { type: 'stderr', data: new TextEncoder().encode('boom') },
    { type: 'exit', code: 3, signal: 0 },
  ]);
});

test('it prints the bytes that flood asks for, from HEAD to TAIL', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['flood', '5000'] });
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode(`HEAD${'x'.repeat(4092)}`) },
    { type: 'stdout', data: new TextEncoder().encode(`${'x'.repeat(900)}TAIL`) },
    { type: 'exit', code: 0, signal: 0 },
  ]);
});

test('it keeps the file that a script writes', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['/bin/sh', '-c', 'cat > "$1"', 'sh', '/srv/note'] });

  stream.writeStdin(new TextEncoder().encode('a note'));
  stream.closeStdin();

  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([{ type: 'exit', code: 0, signal: 0 }]);

  expect(ctx.shell.files).toStrictEqual(
    new Map([['/srv/note', new TextEncoder().encode('a note')]]),
  );
});

test('it runs a shell line that takes arguments and writes no file as the command it holds', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['/bin/sh', '-c', 'echo hi', 'sh', '/srv/note'] });
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('hi\n') },
    { type: 'exit', code: 0, signal: 0 },
  ]);

  expect(ctx.shell.files).toStrictEqual(new Map());
});

test('it prints the first bytes of a file for head', async () => {
  const ctx = await setupTest();

  ctx.shell.files.set('/srv/note', new TextEncoder().encode('a note'));

  const stream = await ctx.open({ argv: ['head', '-c', '3', '/srv/note'] });
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('a n') },
    { type: 'exit', code: 0, signal: 0 },
  ]);
});

test('it writes no file under /readonly', async () => {
  const ctx = await setupTest();

  const stream = await ctx.open({
    argv: ['/bin/sh', '-c', 'cat > "$1"', 'sh', '/readonly/note'],
  });

  stream.closeStdin();

  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    {
      type: 'stderr',
      data: new TextEncoder().encode(
        "mkdir: can't create directory '/readonly': Read-only file system\n",
      ),
    },
    { type: 'exit', code: 1, signal: 0 },
  ]);

  expect(ctx.shell.files).toStrictEqual(new Map());
});

test('it ends wait once its time is over', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['wait', '250'] });

  ctx.waited.resolve();

  const events = await Array.fromAsync(stream.events());

  expect(ctx.waits).toStrictEqual([250]);

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('waited\n') },
    { type: 'exit', code: 0, signal: 0 },
  ]);
});

test.each([
  { name: 'SIGINT', signal: 2, code: 130 },
  { name: 'SIGTERM', signal: 15, code: 143 },
])('it runs any other command until $name ends it', async (row) => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['sleepy'] });

  stream.sendSignal(row.signal);

  const events = await Array.fromAsync(stream.events());

  expect(ctx.shell.signals).toStrictEqual([`sleepy:${String(row.signal)}`]);
  expect(events).toStrictEqual([{ type: 'exit', code: row.code, signal: row.signal }]);
});

test('it ends stubborn with SIGKILL alone', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['stubborn'] });

  stream.sendSignal(15);
  stream.sendSignal(9);

  const events = await Array.fromAsync(stream.events());

  expect(ctx.shell.signals).toStrictEqual(['stubborn:15', 'stubborn:9']);
  expect(events).toStrictEqual([{ type: 'exit', code: 137, signal: 9 }]);
});

test('it ends a command in a terminal on ^C, and keeps the sizes of its terminal', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['sleepy'], tty: true });

  stream.resize(120, 40);
  stream.writeStdin(new TextEncoder().encode('\u0003'));

  const events = await Array.fromAsync(stream.events());

  expect(ctx.shell.input).toStrictEqual(['resize:120x40', '\u0003']);
  expect(events).toStrictEqual([{ type: 'exit', code: 130, signal: 2 }]);
});

test('it keeps the command whose client left while it ran', async () => {
  const ctx = await setupTest();
  const stream = await ctx.open({ argv: ['talk', '1'] });
  const first = await stream.events()[Symbol.asyncIterator]().next();

  stream.close();

  await waitFor(() => {
    expect(ctx.shell.closed).toStrictEqual(['talk 1']);
  });

  expect(first.value).toStrictEqual({
    type: 'stdout',
    data: new TextEncoder().encode('first\n'),
  });
});
