import { UsageError } from '../cli/usage-error';
import { DEFAULT_DETACH_KEY } from '../exec/parse-detach-key';

export const nameArg = {
  type: 'positional',
  description: 'imp: its ID, name or project/name',
  required: true,
} as const;

// The operands past a command's own positionals, which the command reads itself, such as a verb
// form or exec's command line. Without it, impz refuses an operand that no positional takes.
export const operandsArg = {
  type: 'positional',
  description: 'operands the command reads itself',
  multiple: true,
  required: false,
  hidden: true,
} as const;

export const jsonArg = { type: 'boolean', description: 'print JSON' } as const;

export const detachKeyArg = {
  type: 'string',
  description: 'key that detaches from the session: ctrl-<key>, or none',
  default: DEFAULT_DETACH_KEY,
} as const;

export function requireSessionName(session: string): string {
  if (session === '') {
    throw new UsageError('a session needs a name');
  }

  return session;
}
