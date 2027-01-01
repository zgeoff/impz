import { expect, onTestFinished, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import type { StubAnswer } from '@impz/testing/stand-in/images/build-stub-guest';
import { buildStubGuest } from '@impz/testing/stand-in/images/build-stub-guest';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { GuestOutputError, createGuestExec } from './create-guest-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-guest-exec-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test('it runs a step as root and gives its exit code, stdout and stderr', async () => {
  const guest = buildStubGuest(() => ({ stdout: 'out\n', stderr: 'err\n', code: 3 }));

  const result = await createGuestExec(guest.open, startRealTimer)(['docker', 'version'], {
    signal: new AbortController().signal,
  });

  expect(result).toStrictEqual({ exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
});

test('it hands each stderr chunk to onStderr and keeps its tail too', async () => {
  const guest = buildStubGuest(() => ({ stderr: '#5 [2/3] RUN make all\n', code: 1 }));
  const chunks: string[] = [];

  const result = await createGuestExec(guest.open, startRealTimer)(['docker', 'build', '-'], {
    signal: new AbortController().signal,
    onStderr: (chunk) => {
      chunks.push(new TextDecoder().decode(chunk));
    },
  });

  expect(chunks).toStrictEqual(['#5 [2/3] RUN make all\n']);
  expect(result.stderr).toBe('#5 [2/3] RUN make all\n');
});

test('it sends a file to the step as its stdin', async () => {
  const ctx = await setupTest();

  const stdin = Promise.withResolvers<string>();

  const guest = buildStubGuest(async (run) => {
    const bytes = await run.readStdin();

    stdin.resolve(new TextDecoder().decode(bytes));

    return {};
  });

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await createGuestExec(guest.open, startRealTimer)(['docker', 'build', '-'], {
    stdinPath: join(ctx.directoryPath, 'context.tar'),
    signal: new AbortController().signal,
  });

  await expect(stdin.promise).resolves.toBe('the context');
});

test('it rethrows at the exit the error that stopped the stdin', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({}));

  await expect(
    createGuestExec(guest.open, startRealTimer)(['docker', 'build', '-'], {
      stdinPath: join(ctx.directoryPath, 'missing.tar'),
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it hands each stdout chunk to onStdout and keeps none of it', async () => {
  const chunks: string[] = [];

  const guest = buildStubGuest(() => ({
    stdout: ['a', 'b'].map((text) => new TextEncoder().encode(text)),
  }));

  const result = await createGuestExec(guest.open, startRealTimer)(['docker', 'export', 'c'], {
    signal: new AbortController().signal,
    onStdout: (chunk) => {
      chunks.push(new TextDecoder().decode(chunk));

      return Promise.resolve();
    },
  });

  expect(chunks).toStrictEqual(['a', 'b']);
  expect(result.stdout).toBe('');
});

test('it refuses a step that writes past the stdout impd keeps', async () => {
  const guest = buildStubGuest(() => ({
    stdout: ['x'.repeat(1024 ** 2), 'y'].map((text) => new TextEncoder().encode(text)),
  }));

  await expect(
    createGuestExec(guest.open, startRealTimer)(['cat'], { signal: new AbortController().signal }),
  ).rejects.toThrowWithMessage(GuestOutputError, 'cat: wrote more than 1048576 bytes');
});

test('it fails a step that does not exit within its timeout', async () => {
  const guest = buildStubGuest(() => new Promise<StubAnswer>(() => {}));
  const timers = createFakeClock();

  const running = createGuestExec(guest.open, timers.schedule)(['sleep', 'inf'], {
    signal: new AbortController().signal,
    timeoutMs: 20,
  });

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
    expect(readNextDelayMs(timers)).toBe(20);
  });

  fireNextTimer(timers);

  await expect(running).rejects.toThrowWithMessage(Error, 'sleep inf: no exit in 20 ms');
});

test('it kills and closes a step that does not exit within its timeout', async () => {
  const guest = buildStubGuest(() => new Promise<StubAnswer>(() => {}));
  const timers = createFakeClock();

  const running = createGuestExec(guest.open, timers.schedule)(['sleep', 'inf'], {
    signal: new AbortController().signal,
    timeoutMs: 20,
  });

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
    expect(readNextDelayMs(timers)).toBe(20);
  });

  fireNextTimer(timers);

  await expect(running).rejects.toThrowWithMessage(Error, 'sleep inf: no exit in 20 ms');

  expect(guest.runs[0]).toMatchObject({ signals: [9], closed: true });
});

test('it cancels the timeout of a step that exits within it', async () => {
  const guest = buildStubGuest(() => ({ stdout: 'ok' }));
  const timers = createFakeClock();

  await createGuestExec(guest.open, timers.schedule)(['true'], {
    signal: new AbortController().signal,
    timeoutMs: 20,
  });

  expect(readNextDelayMs(timers)).toBeNull();
});

test('it kills and closes a running step whose signal aborts', async () => {
  const guest = buildStubGuest(() => ({ stdout: 'started', stall: true }));

  const controller = new AbortController();

  const started = Promise.withResolvers<void>();

  const running = createGuestExec(guest.open, startRealTimer)(['sleep', 'inf'], {
    signal: controller.signal,
    onStdout: () => {
      started.resolve();

      return Promise.resolve();
    },
  });

  await started.promise;

  controller.abort();

  await expect(running).rejects.toMatchObject({ name: 'AbortError' });

  expect(guest.runs[0]).toMatchObject({ signals: [9], closed: true });
});

test('it closes a step whose signal aborts while it opens', async () => {
  const guest = buildStubGuest(() => new Promise<StubAnswer>(() => {}));

  const controller = new AbortController();

  const running = createGuestExec(guest.open, startRealTimer)(['sleep', 'inf'], {
    signal: controller.signal,
  });

  controller.abort();

  await expect(running).rejects.toMatchObject({ name: 'AbortError' });

  expect(guest.runs[0]).toMatchObject({ signals: [], closed: true });
});

test("it fails a step at its signal's abort while the agent has not yet started it", async () => {
  const controller = new AbortController();

  const exec = createGuestExec(() => new Promise<never>(() => {}), startRealTimer);
  const running = exec(['docker', 'build', '.'], { signal: controller.signal });

  controller.abort();

  await expect(running).rejects.toMatchObject({ name: 'AbortError' });
});

test('it closes a step that the agent starts after its signal aborted', async () => {
  const guest = buildStubGuest(() => new Promise<StubAnswer>(() => {}));
  const started = Promise.withResolvers<void>();

  const controller = new AbortController();

  const exec = createGuestExec(async (request) => {
    await started.promise;

    return guest.open(request);
  }, startRealTimer);

  const running = exec(['docker', 'build', '.'], { signal: controller.signal });

  controller.abort();

  await expect(running).toReject();

  started.resolve();

  await waitFor(() => {
    expect(guest.runs[0]).toMatchObject({ signals: [], closed: true });
  });
});

test('it opens no step once its signal aborted', async () => {
  const guest = buildStubGuest(() => ({}));

  await expect(
    createGuestExec(guest.open, startRealTimer)(['docker', 'version'], {
      signal: AbortSignal.abort(),
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });

  expect(guest.runs).toStrictEqual([]);
});

test("it fails a step whose builder's agent closed the exec before its exit", async () => {
  const guest = buildStubGuest(() => ({ stdout: 'partial', isDropped: true }));

  await expect(
    createGuestExec(guest.open, startRealTimer)(['docker', 'version'], {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrowWithMessage(
    Error,
    "docker version: the builder's agent closed the exec before its exit",
  );
});
