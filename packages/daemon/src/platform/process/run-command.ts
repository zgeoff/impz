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
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { exitCode, stdout, stderr };
}

export type CommandRunner = (
  argv: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export async function runChecked(
  argv: readonly string[],
  options: CommandOptions = {},
  run: CommandRunner = runCommand,
): Promise<string> {
  const result = await run(argv, options);

  if (result.exitCode !== 0) {
    throw buildExitError(argv, result);
  }

  return result.stdout;
}

export function buildExitError(
  argv: readonly string[],
  result: Readonly<
    Pick<CommandResult, 'exitCode' | 'stderr'> & Partial<Pick<CommandResult, 'stdout'>>
  >,
): Error {
  const output = result.stderr.trim() || (result.stdout ?? '').trim();

  return new Error(`${argv.join(' ')} exited ${String(result.exitCode)}: ${output}`);
}
