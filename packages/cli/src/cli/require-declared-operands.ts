import type { ArgSchema, CommandContext } from 'gunshi';
import { listOperands } from './dispatch-verb';
import { UsageError } from './usage-error';

export function requireDeclaredOperands(ctx: Readonly<CommandContext<never>>): void {
  const args: Readonly<Record<string, ArgSchema>> = ctx.args;

  const declared = Object.values(args).filter(
    (arg) => arg.type === 'positional' && arg.multiple !== true,
  ).length;

  const extra = listOperands(ctx)[declared];

  if (extra !== undefined) {
    const where = ctx.commandPath.length === 0 ? '' : ` for ${ctx.commandPath.join(' ')}`;

    throw new UsageError(`unexpected argument ${extra}${where} (see --help)`);
  }
}
