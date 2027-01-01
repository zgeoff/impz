import { appendEvent } from '@impz/durable';
import { P, match } from 'ts-pattern';
import type { ImpLogEntry, LoggedCheckpoint, StoredImpLogEntry } from './imp-log-entry';
import type { ImpRecord } from './list-imps';
import { writeCoreEvent } from './observe-imp-writes';
import type { ImpQueries } from './open-database';
import { toJsonValue } from './to-json-value';

// Run it in the transaction of the change the event describes, so the two commit together.
export async function appendImpEvent(
  db: ImpQueries,
  entry: Readonly<ImpLogEntry>,
  at: number,
): Promise<void> {
  // The entry goes last, because the event stream sends the seq of the last entry a client can read.
  // With the core's row last, a client that has read everything stays one seq below the head, and a
  // prune then resets it.
  await writeCoreEvent(db, entry, at);

  await appendEvent(db, {
    at,
    kind: entry.ev,
    targetId: findTargetId(entry),
    operationId: null,
    payload: toJsonValue(toStoredEntry(entry)),
  });
}

function findTargetId(entry: Readonly<ImpLogEntry>): string | null {
  return match(entry)
    .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => changed.imp.id)
    .with(
      { ev: P.union('CheckpointAdded', 'CheckpointRemoved') },
      (written) => written.checkpoint.impId,
    )
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, (moved) => moved.impId)
    .with({ ev: P.union('GovernorDecision', 'AgentExec', 'broker.setup-failed') }, () => null)
    .exhaustive();
}

// by hand, not through the schema's encode, which would throw on a value the schema refuses and
// so roll back the change the event describes
function toStoredEntry(entry: Readonly<ImpLogEntry>): StoredImpLogEntry {
  return match(entry)
    .returnType<StoredImpLogEntry>()
    .with({ ev: P.union('ImpAdded', 'ImpRemoved') }, (changed) => ({
      ...changed,
      imp: toStoredImp(changed.imp),
    }))
    .with({ ev: 'ImpChanged' }, (update) => {
      const { was, ...changed } = update;

      return {
        ...changed,
        imp: toStoredImp(changed.imp),
        ...(was !== undefined && { was: toStoredImp(was) }),
      };
    })
    .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (checkpoint) => {
      const { imp, ...written } = checkpoint;

      return {
        ...written,
        checkpoint: toStoredCheckpoint(written.checkpoint),
        ...(imp !== undefined && { imp: toStoredImp(imp) }),
      };
    })
    .with(
      {
        ev: P.union(
          'GovernorDecision',
          'AgentExec',
          'MoveStarted',
          'MoveAborted',
          'broker.setup-failed',
        ),
      },
      (named) => {
        const { imp, ...written } = named;

        return { ...written, ...(imp !== undefined && { imp: toStoredImp(imp) }) };
      },
    )
    .exhaustive();
}

function toStoredImp(imp: Readonly<ImpRecord>) {
  return {
    ...imp,
    createdAt: imp.createdAt.getTime(),
    lastActiveAt: imp.lastActiveAt.getTime(),
    lastRequestAt: imp.lastRequestAt?.getTime() ?? null,
    sleptAt: imp.sleptAt?.getTime() ?? null,
    holdUntil: imp.holdUntil?.getTime() ?? null,
    awakeSince: imp.awakeSince?.getTime() ?? null,
  };
}

function toStoredCheckpoint(checkpoint: Readonly<LoggedCheckpoint>) {
  return { ...checkpoint, createdAt: checkpoint.createdAt.getTime() };
}
