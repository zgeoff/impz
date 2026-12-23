import { constants } from 'node:os';
import { ignoreRejection } from '@zgeoff/std';
import type { TestExec, TestExit } from '../types';

// Plays each command in an imp with the same command on this machine, so a test runs real programs
// in a stand-in guest. Give it only commands that change nothing outside the test's own folder.
export async function runLocalCommand(run: TestExec): Promise<TestExit> {
  const env = { PATH: process.env['PATH'] ?? '', TERM: 'xterm', ...run.env };
  const cwd = run.cwd ?? undefined;

  if (run.size !== null) {
    const program = Bun.spawn([...run.argv], {
      env,
      ...(cwd !== undefined && { cwd }),
      terminal: {
        ...run.size,
        data: (_terminal, bytes) => {
          run.stdout.write(new Uint8Array(bytes));
        },
      },
    });

    run.onSignal((signal) => {
      program.kill(signal);
    });

    run.onResize((size) => {
      program.terminal?.resize(size.cols, size.rows);
    });

    run.closed.addEventListener('abort', () => {
      program.kill('SIGKILL');
    });

    ignoreRejection(
      run.stdin.pipeTo(
        new WritableStream({
          write: (bytes) => {
            program.terminal?.write(bytes);
          },
        }),
      ),
      'the input ends with the program',
    );

    await program.exited;

    program.terminal?.close();

    return readExit(program);
  }

  const program = Bun.spawn([...run.argv], {
    env,
    ...(cwd !== undefined && { cwd }),
    stdin: run.stdin,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  run.onSignal((signal) => {
    program.kill(signal);
  });

  run.closed.addEventListener('abort', () => {
    program.kill('SIGKILL');
  });

  await Promise.all([
    writeChunks(program.stdout, run.stdout.write),
    writeChunks(program.stderr, run.stderr.write),
    program.exited,
  ]);

  return readExit(program);
}

// Bun gives the exit of a signal as its name, or as its number for one it has no name for
function readExit(
  program: Readonly<{ exitCode: number | null; signalCode: NodeJS.Signals | number | null }>,
): TestExit {
  const signal = program.signalCode;

  if (signal === null) {
    return { code: program.exitCode ?? 0 };
  }

  return { code: 0, signal: typeof signal === 'number' ? signal : constants.signals[signal] };
}

async function writeChunks(
  stream: ReadableStream<Uint8Array>,
  writeChunk: (bytes: Uint8Array) => void,
): Promise<void> {
  for await (const bytes of stream) {
    writeChunk(bytes);
  }
}
