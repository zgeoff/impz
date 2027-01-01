import { buildExitError } from './build-exit-error';
import type { CommandOptions, CommandRunner } from './types';

export async function runChecked(
  argv: readonly string[],
  options: Readonly<CommandOptions>,
  run: CommandRunner,
): Promise<string> {
  const result = await run(argv, options);

  if (result.exitCode !== 0) {
    throw buildExitError(argv, result);
  }

  return result.stdout;
}
