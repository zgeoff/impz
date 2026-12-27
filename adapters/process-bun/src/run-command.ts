import { readCommandResult } from './read-command-result';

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

const TERMINATION_GRACE_MS = 1000;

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

  let grace: ReturnType<typeof setTimeout> | undefined;

  const forceStop = () => {
    grace = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, TERMINATION_GRACE_MS);
  };

  if (options.signal?.aborted === true) {
    forceStop();
  } else {
    options.signal?.addEventListener('abort', forceStop, { once: true });
  }

  try {
    return await readCommandResult(child);
  } finally {
    options.signal?.removeEventListener('abort', forceStop);
    clearTimeout(grace);
  }
}
