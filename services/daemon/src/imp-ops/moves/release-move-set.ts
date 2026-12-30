import type { OperationRunner } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { ArtifactSets } from '../artifact-sets/types';
import { settleMoveOperations } from './settle-move-operations';

interface ReleaseDeps {
  readonly db: ImpDatabase;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly sets: Pick<ArtifactSets, 'releaseSet'>;
  readonly artifacts: Pick<ArtifactService, 'releaseArtifact'>;
}

// A live send ticket owns the set. Otherwise publish undo removes its index, and capture undo
// also releases every artifact held for the set.
export async function releaseMoveSet(
  deps: Readonly<ReleaseDeps>,
  ticketId: string | undefined,
  step: 'capture' | 'publish',
): Promise<void> {
  if (ticketId === undefined) {
    return;
  }

  const ticket = await readSendTicket(deps.db, ticketId);

  if (ticket?.done_at === null) {
    return;
  }

  return step === 'publish'
    ? releaseMoveIndex(deps, ticketId)
    : releaseMoveArtifacts(deps, ticketId);
}

async function releaseMoveIndex(deps: Readonly<ReleaseDeps>, ticketId: string): Promise<void> {
  await settleMoveOperations(deps, `set:move/${ticketId}`);

  await deps.sets.releaseSet(`move/${ticketId}`);
}

async function releaseMoveArtifacts(deps: Readonly<ReleaseDeps>, ticketId: string): Promise<void> {
  const holder = `set:move/${ticketId}` as const;

  await releaseMoveIndex(deps, ticketId);

  const held = await deps.db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', holder)
    .execute();

  for (const row of held) {
    await deps.artifacts.releaseArtifact(row.artifact_id, { holder });
  }
}
