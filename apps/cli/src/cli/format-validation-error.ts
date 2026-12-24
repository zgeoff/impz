import { isArgsValidationError } from 'gunshi';
import type { ArgsValidationError } from 'gunshi';
import { P, match } from 'ts-pattern';

export function formatValidationError(error: AggregateError, command: string): string | null {
  const errors: readonly unknown[] = error.errors;
  const refused = errors.filter((each) => isArgsValidationError(each));

  const unknown = refused.flatMap((each) =>
    each.code === 'err:arg:unknown-option' ? [String(each.values['rawName'])] : [],
  );

  if (unknown.length > 0) {
    const noun = unknown.length === 1 ? 'flag' : 'flags';
    const where = command === '' ? '' : ` for ${command}`;

    return `unknown ${noun} ${unknown.join(', ')}${where} (see --help)`;
  }

  const [first] = refused;

  return first === undefined ? null : formatArgError(first);
}

function formatArgError(error: Readonly<ArgsValidationError>): string {
  const values = error.values;
  const flag = getDisplayName(values['displayName'], values['name']);

  return match(error.code)
    .with('err:arg:invalid-choice', () => {
      const choices: unknown = values['choiceValues'];
      const list = Array.isArray(choices) ? choices.map(String).join(', ') : '';

      return `${flag} must be one of ${list}`;
    })
    .with(
      'err:arg:invalid-type',
      () => `${flag} must be a whole number, not ${String(values['actual'])}`,
    )
    .with('err:arg:custom-parse', () => {
      const reason = values['reason'];
      const why = typeof reason === 'string' ? reason : error.message;

      return formatParseFailure(flag, why);
    })
    .with(
      'err:arg:too-small',
      () => `${flag} must be at least ${String(values['min'])}, not ${String(values['actual'])}`,
    )
    .with(
      'err:arg:too-large',
      () => `${flag} must be at most ${String(values['max'])}, not ${String(values['actual'])}`,
    )
    .with(
      'err:arg:too-short',
      () => `${flag} must be at least ${String(values['minLength'])} characters`,
    )
    .with(
      'err:arg:too-long',
      () => `${flag} must be at most ${String(values['maxLength'])} characters`,
    )
    .with('err:arg:pattern-mismatch', () => `${flag} must match ${String(values['pattern'])}`)
    .with('err:arg:conflict', () => {
      const other = getDisplayName(values['conflictDisplayName'], values['conflictName']);

      return `${flag} does not go with ${other}`;
    })
    .with('err:arg:required-positional', () => `missing ${flag.toUpperCase()} (see --help)`)
    .with('err:arg:required-option', () => `${flag} is required (see --help)`)
    .with('err:arg:missing-value', () =>
      flag === '--host'
        ? '--host needs a saved host name (see impz hosts list)'
        : `${flag} needs a value`,
    )
    .with(
      P.union(
        undefined,
        'err:arg:unknown-option',
        'err:arg:unexpected-value',
        'err:arg:invalid-default',
        'err:arg:unexpected-positional',
      ),
      () => `${error.message} (see --help)`,
    )
    .exhaustive();
}

function getDisplayName(displayName: unknown, name: unknown): string {
  const text = typeof displayName === 'string' ? displayName : String(name);

  return text.startsWith("'--") ? `--${String(name)}` : text.replaceAll("'", '');
}

function formatParseFailure(flag: string, reason: string): string {
  return reason.startsWith(flag) ? reason : `${flag}: ${reason}`;
}
