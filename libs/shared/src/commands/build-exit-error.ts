import type { CommandResult } from './types';

export function buildExitError(
  argv: readonly string[],
  result: Readonly<
    Pick<CommandResult, 'exitCode' | 'stderr'> & Partial<Pick<CommandResult, 'stdout'>>
  >,
): Error {
  const output = result.stderr.trim() || (result.stdout ?? '').trim();

  return new Error(`${argv.join(' ')} exited ${String(result.exitCode)}: ${output}`);
}
