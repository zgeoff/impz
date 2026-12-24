import { readFeatures } from '@impz/client';
import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { loadCliConfig } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import type { ImpClient } from '../config/create-imp-client';
import { requireMutualTrust } from './require-mutual-trust';

/* @internal */
export async function runMove(run: MoveRun): Promise<MoveResult> {
  if (run.mode === 'abort') {
    // impd refuses with CONFLICT the abort of a move that the target committed
    await run.from.moves.abort({ name: run.name });

    return { name: run.name, movedTo: null };
  }

  const issuers = await requireMutualTrust(run);

  await requireMoveSets(run);

  const imp = await stopFirst(run);

  await run.from.moves.send({ name: imp, to: issuers.target });

  return { name: run.name, movedTo: run.toHost };
}

export const moveCommand = defineCommand({
  name: 'move',
  description:
    'Move an imp to another saved host: a running or stopped one cold, a sleeping one with its memory (see docs/guides/hosts.md)',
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

// A person typed --stop, so the imp's leases end rather than refuse it, as impz stop ends them. The
// send names the stopped imp by its ID, so an imp made under the name in between never moves.
async function stopFirst(run: MoveRun): Promise<string> {
  if (!run.stop) {
    return run.name;
  }

  const stopped = await run.from.imps.stop({ name: run.name, force: true });

  return stopped.id;
}

// Every move goes over a set, which the source starts and the target receives. A host that reports
// no moves over sets runs an impd from before them, or has them turned off. Both hosts are checked
// before --stop, so a refusal comes before the stop ends the imp's leases and drops its memory.
async function requireMoveSets(run: MoveRun): Promise<void> {
  const sourceLabel = run.fromHost ?? 'this host';

  await requireHostMoveSets(run.from, sourceLabel, run.toHost);
  await requireHostMoveSets(run.to, run.toHost, sourceLabel);
}

async function requireHostMoveSets(client: MoveClient, label: string, peer: string): Promise<void> {
  const features = await readFeatures(client);

  if (features.moveSets === false) {
    throw new UsageError(
      `${label} has IMP_MOVE_SETS off: turn it on there before a move; nothing was changed`,
    );
  }

  if (features.moveSets !== true) {
    throw new UsageError(
      `${label} does not take moves over sets: upgrade its impd, and ${peer}'s, to the same release before a move; nothing was changed`,
    );
  }
}
