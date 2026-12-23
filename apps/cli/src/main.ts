#!/usr/bin/env bun
import { systemClock } from '@zgeoff/std';
import { isCommandNotFoundError } from 'gunshi';
import { cli } from 'gunshi/bone';
import packageJson from '../package.json' with { type: 'json' };
import { buildImpzPlugin } from './cli/build-impz-plugin';
import { readProcessIO } from './cli/command-io';
import type { CommandIO } from './cli/command-io';
import { formatValidationError } from './cli/format-validation-error';
import { mainCommand, subCommands } from './cli/main-command';
import { printFailure } from './cli/print-failure';
import { toSignalExitCode } from './cli/to-signal-exit-code';
import { CommandExitError, CommandLineError, UsageError } from './cli/usage-error';
import { PromptCancelledError } from './prompts/read-token';

interface CliOutcome {
  readonly code: number;

  // the command left handles open, such as a terminal in raw mode, so the
  // process exits at once instead of when they close
  readonly mustExit: boolean;
}

export async function main(args: readonly string[], io: CommandIO): Promise<CliOutcome> {
  try {
    const rendered = await cli([...args], mainCommand, {
      name: 'impz',
      version: packageJson.version,
      description: mainCommand.description,
      subCommands,
      strict: true,
      plugins: [buildImpzPlugin(io)],
    });

    if (rendered !== undefined && rendered !== '') {
      io.print(rendered);
    }

    return { code: 0, mustExit: false };
  } catch (error) {
    return endFailedRun(error, io, isHumanLine(args));
  }
}

function endFailedRun(error: unknown, io: CommandIO, isHuman: boolean): CliOutcome {
  if (error instanceof CommandExitError) {
    return { code: error.code, mustExit: error.mustExit };
  }

  if (error instanceof PromptCancelledError) {
    return { code: toSignalExitCode('SIGINT') ?? 1, mustExit: false };
  }

  const refused = formatRefusedLine(error);
  const failure = refused === null ? error : new UsageError(refused);

  return { code: printFailure(failure, io, isHuman), mustExit: false };
}

function formatRefusedLine(error: unknown): string | null {
  if (error instanceof CommandLineError) {
    return formatRefusal(error.refusal, error.command);
  }

  if (isCommandNotFoundError(error)) {
    return `unknown command ${error.commandName} (see impz --help)`;
  }

  return error instanceof AggregateError ? formatRefusal(error, '') : null;
}

function formatRefusal(error: AggregateError, command: string): string | null {
  const errors: readonly unknown[] = error.errors;
  const notFound = errors.find((each) => isCommandNotFoundError(each));

  if (notFound !== undefined) {
    return `unknown command ${notFound.commandName} (see impz --help)`;
  }

  return formatValidationError(error, command);
}

// gunshi hands over no flags with a command line it refuses, so the words before `--` tell
function isHumanLine(args: readonly string[]): boolean {
  const terminator = args.indexOf('--');
  const own = terminator === -1 ? args : args.slice(0, terminator);

  // the last one counts, as it does on a command line gunshi accepts
  const flag = own.findLast((word) => word === '--human' || word.startsWith('--human='));

  return flag !== undefined && flag !== '--human=false';
}

if (import.meta.main) {
  const outcome = await main(process.argv.slice(2), readProcessIO(systemClock));

  if (outcome.mustExit) {
    process.exit(outcome.code);
  }

  process.exitCode = outcome.code;
}
