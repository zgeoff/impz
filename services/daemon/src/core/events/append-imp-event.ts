import { appendEvent } from '@impz/durable';
import { P, match } from 'ts-pattern';
import type { ImpQueries } from '../../platform/db/open-database';
import { toJsonValue } from '../../platform/db/to-json-value';
import type { ImpRecord } from '../rows/list-imps';
import { publishCoreEvent, readCorePart } from '../rows/observe-imp-writes';
import type { ImpLogEntry, LoggedCheckpoint, StoredImpLogEntry } from './imp-log-entry';

// Run it in the transaction of the change the event describes, so the two commit together. One row
// serves the API and the core, because the cut of the log and the limit of a page count rows.
export async function appendImpEvent(
  db: ImpQueries,
  entry: Readonly<ImpLogEntry>,
  at: number,
): Promise<void> {
  const core = await readCorePart(db, entry);

  await appendEvent(db, {
    at,
    kind: entry.ev,
    targetId: findTargetId(entry),
    operationId: null,
    payload: toJsonValue({ ...toStoredEntry(entry), ...(core !== null && { core }) }),
  });

  if (core !== null) {
    publishCoreEvent(db);
  }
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
      imp: toWrittenImp(changed.imp),
    }))
    .with({ ev: 'ImpChanged' }, (update) => {
      const { was, ...changed } = update;

      return {
        ...changed,
        imp: toWrittenImp(changed.imp),
        ...(was !== undefined && { was: toWrittenImp(was) }),
      };
    })
    .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (checkpoint) => {
      const { imp, ...written } = checkpoint;

      return {
        ...written,
        checkpoint: toStoredCheckpoint(written.checkpoint),
        ...(imp !== undefined && { imp: toWrittenImp(imp) }),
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

        return { ...written, ...(imp !== undefined && { imp: toWrittenImp(imp) }) };
      },
    )
    .exhaustive();
}

function toWrittenImp(imp: Readonly<ImpRecord>) {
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
