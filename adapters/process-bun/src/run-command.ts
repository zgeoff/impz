import type { ReadableStreamDefaultReader } from 'node:stream/web';

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  readonly env?: Readonly<Record<string, string>>;

  readonly signal?: AbortSignal;

  // written to the command's stdin; none leaves it closed
  readonly stdin?: string;
}

export async function runCommand(
  argv: readonly string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const child = Bun.spawn([...argv], {
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',

    // process.env as it is now: Bun's own default is the env impd started with
    env: options.env === undefined ? process.env : { ...options.env },
    ...(options.signal !== undefined && { signal: options.signal }),
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    readPipe(child.stdout, child.exited),
    readPipe(child.stderr, child.exited),
    child.exited,
  ]);

  return { exitCode, stdout, stderr };
}

// A pipe can stay open after its command exits, when a child the command left holds it, or when an
// abort lands as the command exits on its own, so a read that outlasts the exit by this long ends
// with what it has read.
const PIPE_GRACE_MS = 1000;

async function readPipe(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<number>,
): Promise<string> {
  const reader = stream.getReader();
  const read = readAll(reader);

  await Promise.race([read, exited]);

  const grace = setTimeout(() => {
    void reader.cancel();
  }, PIPE_GRACE_MS);

  const text = await read;

  clearTimeout(grace);

  return text;
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();

  let text = '';

  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    text += decoder.decode(chunk.value, { stream: true });
  }

  return text + decoder.decode();
}
