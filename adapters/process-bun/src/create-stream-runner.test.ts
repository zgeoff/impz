import { expect, onTestFinished, test } from 'bun:test';
import { createStreamRunner } from './create-stream-runner';

test('#readFrom streams the stdout of a command', async () => {
  const runner = createStreamRunner();
  const command = runner.readFrom(['sh', '-c', 'echo hello']);

  onTestFinished(() => command.stop());

  const stdout = await new Response(command.stdout).text();

  expect(stdout).toBe('hello\n');
});

test('#readFrom ends a command stopped on purpose quietly', async () => {
  const runner = createStreamRunner();
  const command = runner.readFrom(['sleep', '10']);

  onTestFinished(() => command.stop());

  await command.stop();

  await expect(command.done).resolves.toBeUndefined();
});

test('#readFrom rejects with the stderr of a command that fails', async () => {
  const runner = createStreamRunner();
  const command = runner.readFrom(['sh', '-c', 'echo broken >&2; exit 3']);

  onTestFinished(() => command.stop());

  await expect(command.done).rejects.toThrowWithMessage(
    Error,
    'sh -c echo broken >&2; exit 3 exited 3: broken',
  );
});

test('#writeTo feeds the whole stream to the stdin of a command', async () => {
  const runner = createStreamRunner();

  await expect(
    runner.writeTo(['sh', '-c', 'test "$(cat)" = hello'], new Blob(['hello']).stream()),
  ).resolves.toBeUndefined();
});

test('#writeTo cancels while a child has stopped reading stdin', async () => {
  const runner = createStreamRunner();

  const input = new Blob([new Uint8Array(1024 * 1024)]).stream();

  await expect(
    runner.writeTo(['sleep', '1'], input, { signal: AbortSignal.timeout(100) }),
  ).rejects.toMatchObject({ name: 'TimeoutError' });

  expect(input.locked).toBe(false);
});

test('#writeTo times out a child that makes no progress on stdin', async () => {
  const runner = createStreamRunner();

  const input = new Blob([new Uint8Array(1024 * 1024)]).stream();

  await expect(runner.writeTo(['sleep', '1'], input, { idleMs: 100 })).rejects.toThrow(
    'Subprocess stream stopped progressing',
  );

  expect(input.locked).toBe(false);
});

test('#writeTo rejects with the stderr of a command that fails', async () => {
  const runner = createStreamRunner();

  await expect(
    runner.writeTo(
      ['sh', '-c', 'cat >/dev/null; echo refused >&2; exit 1'],
      new Blob(['x']).stream(),
    ),
  ).rejects.toThrowWithMessage(
    Error,
    'sh -c cat >/dev/null; echo refused >&2; exit 1 exited 1: refused',
  );
});
