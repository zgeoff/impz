import type { Imp, MovePlan, MoveStatus, WarmHost } from '@impz/api';
import { readFeatures } from '@impz/client';
import { nameArg } from '../args/name-arg';
import { toProgressOutput } from '../cli/command-io';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { loadCliConfig } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import type { ImpClient } from '../config/create-imp-client';
import { createCopyProgress } from '../cp/copy-progress';
import type { ProgressOutput } from '../cp/copy-progress';
import { requireMutualTrust } from './require-mutual-trust';

const POLL_MS = 1000;

/* @internal */
export async function runMove(run: MoveRun): Promise<void> {
  if (run.mode === 'abort') {
    const status = await run.from.moves.abort({ name: run.name });

    const line = status.isDone
      ? `${run.name}: ${run.toHost} had committed it already; the move is complete`
      : `${run.name}: move aborted; it stays here`;

    run.print(line);

    return;
  }

  if (run.mode === 'resume') {
    await runResume(run);

    return;
  }

  const issuers = await requireMutualTrust(run);
  const isOverSets = await readIsOverSets(run);

  if (isOverSets) {
    await run.from.moves.send({ name: run.name, to: issuers.target });

    run.print(`${run.name}: moved to ${run.toHost}`);

    return;
  }

  // The target's ticket holds the imp's name and project, which the reference the person typed may
  // not spell.
  const imp = await run.from.imps.get({ name: run.name });
  const info = await run.to.system.info();
  const facts = await readFacts(run);

  const plan = await run.from.moves.prepare({
    name: imp.id,
    stop: run.stop,

    // a person typed --stop, so the imp's leases end rather than refuse it
    ...(run.stop && { force: true }),
    targetStorage: info.storage.backend,
    ...(facts !== null && { target: facts }),
  });

  const ticket = await requireTicket(run, imp, { plan, from: issuers.source });

  await run.from.moves.send({
    name: imp.id,
    to: ticket.peerUrl,
    ticket: ticket.ticket,
    peer: issuers.target,
  });

  const status = await waitForSend(run, imp.id, plan.bytes);

  requireDone(run, status);

  const how = plan.warm === null ? '' : ', asleep with its memory';

  run.print(`${run.name}: moved to ${run.toHost}${how}`);
}

export const moveCommand = defineCommand({
  name: 'move',
  description:
    'Move an imp to another saved host: a stopped one cold, a sleeping one with its memory (see docs/guides/hosts.md)',
  args: {
    name: nameArg,
    to: { type: 'positional', description: 'saved host to move it to', required: true },
    stop: {
      type: 'boolean',
      description: 'stop a running or sleeping imp first, ending its leases: a cold move',
    },
    resume: { type: 'boolean', description: 'commit a move the target verified' },
    abort: { type: 'boolean', description: 'end a move; the imp stays here' },
  },
  run: async (ctx) => {
    await runAction(ctx.extensions.impz, async (client, source) => {
      if (ctx.values.resume === true && ctx.values.abort === true) {
        throw new UsageError('--resume and --abort do not go together');
      }

      const target = loadCliConfig(
        ctx.extensions.impz.io.env,
        ctx.values.to,
        ctx.extensions.impz.io.printError,
      );

      const mode = readMode(ctx.values.resume === true, ctx.values.abort === true);

      await runMove({
        name: ctx.values.name,
        from: client,
        to: createImpClient(target),
        typedHost: ctx.extensions.impz.host,
        fromHost: source.host,
        toHost: ctx.values.to,
        mode,
        stop: ctx.values.stop === true,
        output: toProgressOutput(ctx.extensions.impz.io),
        print: (line) => {
          ctx.extensions.impz.io.print(line);
        },
        wait: (durationMs) => Bun.sleep(durationMs),
        now: Date.now,
      });
    });
  },
});

type MoveClient = Pick<ImpClient, 'hosts' | 'imps' | 'moves' | 'system'>;

export interface MoveRun {
  readonly name: string;
  readonly from: MoveClient;
  readonly to: MoveClient;
  readonly typedHost: string | null;
  readonly fromHost: string | null;
  readonly toHost: string;
  readonly mode: 'move' | 'resume' | 'abort';
  readonly stop: boolean;
  readonly output: ProgressOutput;
  readonly print: (line: string) => void;
  readonly wait: (durationMs: number) => Promise<void>;
  readonly now: () => number;
}

function readMode(isResume: boolean, isAbort: boolean): MoveRun['mode'] {
  if (isResume) {
    return 'resume';
  }

  return isAbort ? 'abort' : 'move';
}

// both hosts take a move over a set only when each has the setting on; a move that stops
// the imp first, or carries its memory, still goes the older way
async function readIsOverSets(run: MoveRun): Promise<boolean> {
  if (run.stop) {
    return false;
  }

  const imp = await run.from.imps.get({ name: run.name });

  // a sleeping imp carries its memory, which a set does not
  if (imp.state !== 'running' && imp.state !== 'stopped') {
    return false;
  }

  const source = await readFeatures(run.from);
  const target = await readFeatures(run.to);

  return source.moveSets === true && target.moveSets === true;
}

// an older target has no facts to give, and takes cold moves only
async function readFacts(run: MoveRun): Promise<WarmHost | null> {
  try {
    return await run.to.moves.facts();
  } catch {
    return null;
  }
}

// a refused ticket leaves the source marked: the mark comes off first
async function requireTicket(
  run: MoveRun,
  imp: Readonly<Imp>,
  ticketed: Readonly<{ plan: MovePlan; from: string }>,
) {
  const plan = ticketed.plan;

  try {
    return await run.to.moves.receive({
      name: imp.name,
      project: imp.project ?? null,
      bytes: plan.bytes,
      from: ticketed.from,
      ...(plan.warm !== null && { warm: plan.warm }),
    });
  } catch (error) {
    await run.from.moves.abort({ name: imp.id });

    throw error;
  }
}

async function runResume(run: MoveRun): Promise<void> {
  const issuers = await requireMutualTrust(run);
  const imp = await run.from.imps.get({ name: run.name });
  const before = await run.from.moves.status({ name: imp.id });

  if (before.state !== 'moved') {
    throw new UsageError(
      `${run.name} has no verified move to resume (state: ${before.state ?? 'none'}); run impz move again`,
    );
  }

  // the imp keeps its ID on the target, where a name may sit in a project
  const ticket = await run.to.moves.reissue({ name: imp.id, from: issuers.source });

  const status = await run.from.moves.resume({
    name: imp.id,
    ticket: ticket.ticket,
    peer: issuers.target,
  });

  requireDone(run, status);

  run.print(`${run.name}: moved to ${run.toHost}`);
}

async function waitForSend(run: MoveRun, impId: string, totalBytes: number): Promise<MoveStatus> {
  const progress = createCopyProgress(run.output, run.now, 'impz move');
  let shown = 0;

  progress.setTotal(totalBytes);

  for (;;) {
    const status = await run.from.moves.status({ name: impId });

    // the source counts its sent bytes again from 0 once the send is done,
    // so the line never steps back
    const sent = Math.max(status.sentBytes, shown);

    progress.add(sent - shown);

    shown = sent;

    if (status.isDone || status.error !== null) {
      progress.finish();

      return status;
    }

    await run.wait(POLL_MS);
  }
}

function requireDone(run: MoveRun, status: Readonly<MoveStatus>): void {
  if (status.isDone) {
    return;
  }

  throw new Error(
    `${run.name}: the move failed: ${status.error ?? 'unknown error'}${readFailureHint(run, status)}`,
  );
}

function readFailureHint(run: MoveRun, status: Readonly<MoveStatus>): string {
  if (status.state === 'moved') {
    return `; run impz move ${run.name} ${run.toHost} --resume, or --abort`;
  }

  if (status.state === 'sending') {
    return `; the imp stays marked here: run impz move ${run.name} ${run.toHost} --abort once ${run.toHost} answers`;
  }

  return '; nothing changed on either host';
}
