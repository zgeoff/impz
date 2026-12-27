import { expect, onTestFinished, test } from 'bun:test';
import { readCommandResult } from './read-command-result';

test.each(['stdout', 'stderr'] as const)(
  'it reaps a running process before reporting a broken %s pipe',
  async (pipe) => {
    const child = Bun.spawn(['sleep', '30'], { stdout: 'pipe', stderr: 'pipe' });

    onTestFinished(async () => {
      child.kill('SIGKILL');

      await child.exited;
    });

    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('pipe closed'));
      },
    });

    const result = readCommandResult({
      stdout: child.stdout,
      stderr: child.stderr,
      [pipe]: broken,
      exited: child.exited,
      kill: (signal) => {
        child.kill(signal);
      },
    });

    await expect(result).rejects.toThrow('pipe closed');

    expect(child.signalCode).toBe('SIGKILL');
  },
);
