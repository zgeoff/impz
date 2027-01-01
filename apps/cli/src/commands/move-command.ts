import { waitForMove } from '@impz/client/internal';
import { nameArg } from '../args/name-arg';
import type { CommandIO } from '../cli/command-io';
import { defineCommand } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { runAction } from '../cli/run-action';
import { loadCliConfig } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import type { ImpClient } from '../config/create-imp-client';
import { waitWithHint } from '../operations/wait-with-hint';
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

    return { name: run.name, movedTo: null, left: [] };
  }

  const issuers = await requireMutualTrust(run);

  const sent = await run.from.moves.send({
    name: run.name,
    to: issuers.target,
    ...(run.stop && { stop: true }),
  });

  const ended = await waitWithHint(run.io, formatMoveHint(run), (signal) =>
    waitForMove(run.from, sent.ticket, { signal }),
  );

  if (ended.why !== null) {
    throw new RefusedError(ended.why.code, ended.why.message);
  }

  return { name: run.name, movedTo: run.toHost, left: ended.left };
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
        io: ctx.extensions.impz.io,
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

  // what the target didn't get, such as a lease or a private network, each with the reason
  readonly left: readonly Readonly<{ what: string; why: string }>[];
}

function formatMove(result: MoveResult): string {
  if (result.movedTo === null) {
    return `${result.name}: move aborted; it stays here`;
  }

  return [
    `${result.name}: moved to ${result.movedTo}`,
    ...result.left.map((each) => `  left behind: ${each.what} (${each.why})`),
  ].join('\n');
}

// The source knows the imp until it is gone from there, and the target from then on.
function formatMoveHint(run: Pick<MoveRun, 'name' | 'toHost' | 'typedHost'>): string {
  const source = run.typedHost === null ? 'impz' : `impz --host ${run.typedHost}`;

  return `the wait ended but the move goes on; run ${source} explain ${run.name}, or impz --host ${run.toHost} explain ${run.name} once it is there`;
}

type MoveClient = Pick<ImpClient, 'hosts' | 'imps' | 'moves' | 'system'>;

interface MoveRun {
  readonly io: Pick<CommandIO, 'printError' | 'signals'>;
  readonly name: string;
  readonly from: MoveClient;
  readonly to: MoveClient;
  readonly typedHost: string | null;
  readonly fromHost: string | null;
  readonly toHost: string;
  readonly mode: 'move' | 'abort';
  readonly stop: boolean;
}
