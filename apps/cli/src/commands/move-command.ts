import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { loadCliConfig } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import type { ImpClient } from '../config/create-imp-client';
import { readOpenMove } from './read-open-move';
import { requireMutualTrust } from './require-mutual-trust';

/* @internal */
export async function runMove(run: MoveRun): Promise<MoveResult> {
  if (run.mode === 'abort') {
    const open = await readOpenMove(run.from, run.name);

    // Without a move, the read refuses the name of an imp that this host lacks. impd refuses with
    // CONFLICT the abort of a move that the target committed.
    await (open === null
      ? run.from.imps.get({ name: run.name })
      : run.from.moves.abort({ ticket: open.ticket }));

    return { name: run.name, movedTo: null };
  }

  const issuers = await requireMutualTrust(run);

  await run.from.moves.send({
    name: run.name,
    to: issuers.target,
    ...(run.stop && { stop: true }),
  });

  return { name: run.name, movedTo: run.toHost };
}

export const moveCommand = defineCommand({
  name: 'move',
  description:
    'Move an imp to another saved host: a running or stopped one cold, a sleeping one with its memory',
  args: {
    name: nameArg,
    to: { type: 'positional', description: 'saved host to move it to', required: true },
    stop: {
      type: 'boolean',
      description: 'stop a running or sleeping imp first, ending its leases, so it lands stopped',
    },
    abort: { type: 'boolean', description: 'end a move; the imp stays here' },
  },
  run: async (ctx) => {
    await runAction(ctx.extensions.impz, async (client, source) => {
      const target = loadCliConfig(
        ctx.extensions.impz.io.env,
        ctx.values.to,
        ctx.extensions.impz.io.printError,
      );

      const result = await runMove({
        name: ctx.values.name,
        from: client,
        to: createImpClient(target),
        typedHost: ctx.extensions.impz.host,
        fromHost: source.host,
        toHost: ctx.values.to,
        mode: ctx.values.abort === true ? 'abort' : 'move',
        stop: ctx.values.stop === true,
      });

      ctx.extensions.impz.print(result, formatMove);
    });
  },
});

interface MoveResult {
  readonly name: string;

  // null when the move ended early and the imp stayed
  readonly movedTo: string | null;
}

function formatMove(result: MoveResult): string {
  return result.movedTo === null
    ? `${result.name}: move aborted; it stays here`
    : `${result.name}: moved to ${result.movedTo}`;
}

type MoveClient = Pick<ImpClient, 'hosts' | 'imps' | 'moves' | 'system'>;

interface MoveRun {
  readonly name: string;
  readonly from: MoveClient;
  readonly to: MoveClient;
  readonly typedHost: string | null;
  readonly fromHost: string | null;
  readonly toHost: string;
  readonly mode: 'move' | 'abort';
  readonly stop: boolean;
}
