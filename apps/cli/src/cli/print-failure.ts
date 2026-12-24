import { formatJson } from '../output/format-json';
import { buildFailure } from './build-failure';
import type { Failure } from './build-failure';
import type { CommandIO } from './command-io';
import { formatError } from './run-action';

const EXIT_CODES = { refused: 1, usage: 2, unavailable: 3, bug: 4 } as const;

// Prints what went wrong as one line on stderr, and returns the exit code that says who can put it
// right.
export function printFailure(error: unknown, io: CommandIO, isHuman: boolean): number {
  const failure = buildFailure(error);
  const line = isHuman ? `impz: ${formatError(error)}` : formatFailure(failure);

  io.printError(line);

  return EXIT_CODES[failure.kind];
}

function formatFailure(failure: Failure): string {
  return formatJson({ error: failure });
}
