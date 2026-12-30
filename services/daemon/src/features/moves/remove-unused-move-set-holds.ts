import { readOpenOperations } from '@impz/durable';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { MoveFileHolds } from './move-file-holds';
import { collectIndexArtifactIDs } from './sets/collect-index-artifact-ids';
import { ARTIFACT_PUBLISH_KIND } from './sets/constants';
import { OciIndexSchema } from './sets/oci-index-schema';
import { toSha256Digest } from './sets/to-sha256-digest';

// Removes the set of a move that has ended, and each hold of its ticket that no other set of the
// same holder needs. It answers false, and keeps the holds, while it can't tell which ones those are.
export async function removeUnusedMoveSetHolds(
  trx: ImpTransaction,
  ticketId: string,
  files: Pick<MoveFileHolds, 'buildHolder' | 'dropUnlistedFiles'>,
): Promise<boolean> {
  const holder = files.buildHolder('move', ticketId);
  const name = `move/${ticketId}`;

  const offer = await trx
    .selectFrom('set_indexes')
    .select('holder')
    .where('name', '=', name)
    .executeTakeFirst();

  if (offer !== undefined) {
    if (offer.holder !== holder) {
      getImpdLogger('move').warning(
        'move {ticket} has a set under a different holder, keeping its holds',
        { ticket: ticketId },
      );

      return false;
    }

    const removed = await trx.deleteFrom('set_indexes').where('name', '=', name).executeTakeFirst();

    invariant(removed.numDeletedRows === 1n, `set ${name}: its index was not removed`);
  }

  // A publication writes caller holds before it publishes an index. Let it
  // finish before deciding what the remaining indexes no longer need.
  const pending = await readOpenOperations(trx, { kind: ARTIFACT_PUBLISH_KIND });

  if (
    pending.some((operation) => isRecord(operation.params) && operation.params['holder'] === holder)
  ) {
    getImpdLogger('move').info(
      'move {ticket} ended while a set of its holder is being published, keeping its holds until then',
      { ticket: ticketId },
    );

    return false;
  }

  const siblings = await trx
    .selectFrom('set_indexes')
    .select(['index_json', 'digest'])
    .where('holder', '=', holder)
    .execute();

  const kept = new Set<string>();

  for (const sibling of siblings) {
    const parsed = OciIndexSchema.safeParse(JSON.parse(sibling.index_json));

    if (
      !parsed.success ||
      toSha256Digest(sibling.index_json) !== sibling.digest ||
      collectIndexArtifactIDs(parsed.data).length !== parsed.data.manifests.length
    ) {
      getImpdLogger('move').warning(
        'move {ticket} shares a holder with an unreadable set, keeping its holds',
        { ticket: ticketId },
      );

      return false;
    }

    for (const id of collectIndexArtifactIDs(parsed.data)) {
      kept.add(id);
    }
  }

  await files.dropUnlistedFiles(holder, [...kept], trx);

  return true;
}
