import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { ignoreRejection } from '@zgeoff/std';
import type { CommandResult } from './run-command';

interface CommandProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly kill: (signal: 'SIGKILL') => void;
}

export async function readCommandResult(child: Readonly<CommandProcess>): Promise<CommandResult> {
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readPipe(child.stdout, child.exited),
      readPipe(child.stderr, child.exited),
      child.exited,
    ]);

    return { exitCode, stdout, stderr };
  } catch (error) {
    child.kill('SIGKILL');

    await child.exited;

    throw error;
  }
}

// A pipe can stay open after its command exits: a child the command left holds it, or an abort
// lands as the command exits on its own and Bun never ends the read
const PIPE_GRACE_MS = 1000;

async function readPipe(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<number>,
): Promise<string> {
  const reader = stream.getReader();
  const read = readAll(reader);

  const first = await Promise.race([read, exited]);

  if (typeof first === 'string') {
    return first;
  }

  const grace = setTimeout(() => {
    ignoreRejection(reader.cancel(), 'the pending read carries the same error to the caller');
  }, PIPE_GRACE_MS);

  try {
    return await read;
  } finally {
    clearTimeout(grace);
  }
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();

  let text = '';

  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    text += decoder.decode(chunk.value, { stream: true });
  }

  return text + decoder.decode();
}
