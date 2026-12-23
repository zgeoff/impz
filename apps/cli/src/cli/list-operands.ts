import type { CommandContext } from 'gunshi';

export function listOperands(ctx: Readonly<CommandContext<never>>): string[] {
  return ctx.positionals.slice(ctx.commandPath.length);
}
