import { parseSetHeader } from '../../features/moves/parse-set-header';
import { ArtifactSetError } from '../../features/moves/sets/artifact-set-error';
import { createPeerRepository } from '../../features/moves/sets/create-peer-repository';
import { toIndexDigest } from '../../features/moves/sets/to-index-digest';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { readSetTicketText } from '../../platform/db/read-move-ticket';
import { MoveHeaderRefusedError } from './move-header-refused-error';
import { pickHistoryRefusal } from './pick-history-refusal';
import type { SetMoveReceiveParts } from './types';

// Reads the set's index from its sender and refuses a header whose checkpoints are not the ones
// the ticket was opened for, so a set that lies about them is refused before any of its blobs is
// read. Answers the digest of the index it checked, which the fetch then takes alone.
export async function requireOfferedHistory(
  deps: Readonly<{ db: ImpDatabase; parts: Pick<SetMoveReceiveParts, 'peer'> }>,
  row: Readonly<MoveTicketRow>,
  target: Readonly<{ url: string; issuer: string }>,
  signal: AbortSignal,
): Promise<string> {
  const text = await readSetTicketText(deps.db, row.id);

  if (text === undefined) {
    throw new Error(`the set ticket ${row.id} has no secret to read its set with`);
  }

  const repository = createPeerRepository(deps.parts.peer, {
    issuer: target.issuer,
    resolve: () => Promise.resolve({ url: target.url, issuer: target.issuer, ticket: text }),
  });

  const index = await repository.readIndex(`move/${row.id}`, signal);

  if (index === undefined) {
    throw new ArtifactSetError('SET_MISSING', `no set named move/${row.id}`);
  }

  const parsed = parseSetHeader(index.annotations, row.warm !== null);

  if ('refusal' in parsed) {
    throw new MoveHeaderRefusedError('BAD_REQUEST', parsed.refusal);
  }

  const refusal = pickHistoryRefusal(parsed.header.checkpoints, row);

  if (refusal !== null) {
    throw new MoveHeaderRefusedError('BAD_REQUEST', refusal);
  }

  return toIndexDigest(index);
}
