import * as z from 'zod';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { readOpenRemovals } from '../../platform/db/read-open-removals';
import type { LiveGuard } from '../../platform/db/types';
import { buildStagedArtifactId } from '../../vm/storage/build-staged-artifact-id';
import { parseStorageKey } from '../../vm/storage/parse-storage-key';
import type { LiveStorage } from '../../vm/storage/storage-backend';
import { toReplayDiskId } from '../../vm/storage/to-replay-disk-id';
import { ARTIFACT_CREATE_KIND } from './artifacts/constants';
import { FetchPublicationSchema } from './artifacts/fetch-publication-schema';

// One transaction checks the credential and reads every name, so nothing changes between two reads.
// The keys that are being published come first: a key whose row commits leaves that set only after
// the commit.
export function readLiveStorage(
  db: ImpDatabase,
  publishingKeys: ReadonlySet<string> = new Set(),
  guard?: LiveGuard,
): Promise<LiveStorage> {
  const publishing = [...publishingKeys];

  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    return readNames(trx, publishing);
  });
}

const RemovalStages = z.object({ stages: z.array(z.string()) });

// An artifact row of any state names its files, so the sweep never takes the files of a `removing`
// row before retention has.
async function readNames(db: ImpQueries, publishing: readonly string[]): Promise<LiveStorage> {
  const imps = await listImps(db);
  const rows = await db.selectFrom('artifacts').select('storage_key').execute();

  const arrivals = await db
    .selectFrom('artifact_arrivals')
    .select(['stage_key', 'storage_key'])
    .execute();

  const checkpointIds = new Set<string>();
  const imageDigests = new Set<string>();

  const artifactKeys = new Set([
    ...publishing,
    ...arrivals.flatMap((arrival) => [arrival.stage_key, arrival.storage_key]),
  ]);

  const fetches = await db
    .selectFrom('operation_steps')
    .innerJoin('operations', 'operations.id', 'operation_steps.operation_id')
    .select('operation_steps.undo_record')
    .where('operations.state', 'in', ['queued', 'running'])
    .where('operation_steps.name', '=', 'commit')
    .where('operation_steps.undo_record', 'is not', null)
    .execute();

  for (const fetch of fetches) {
    const publication = FetchPublicationSchema.safeParse(JSON.parse(fetch.undo_record ?? 'null'));

    for (const file of publication.data?.fetchPublication ?? []) {
      artifactKeys.add(file.id);
    }
  }

  const templateKeys = new Set<string>();

  for (const row of rows) {
    const parsed = parseStorageKey(row.storage_key);

    if (parsed.kind === 'legacy-checkpoint') {
      checkpointIds.add(parsed.checkpointId);
    }

    if (parsed.kind === 'legacy-image') {
      imageDigests.add(parsed.digest);
    }

    if (parsed.kind === 'artifact') {
      artifactKeys.add(parsed.key);
    }

    if (parsed.kind === 'legacy-template') {
      templateKeys.add(parsed.key);
    }
  }

  const open = await db
    .selectFrom('operations')
    .select(['id', 'kind', 'target_id'])
    .where('state', 'in', ['queued', 'running'])
    .execute();

  // An operation moves the files to the artifact's ID before its row commits, and a restart can cut
  // it in between. A sleep and a capture with memory both save a sleep's files under
  // their own ID.
  for (const work of open) {
    artifactKeys.add(buildStagedArtifactId('sleep', work.id));

    if (work.kind === ARTIFACT_CREATE_KIND && work.target_id !== null) {
      artifactKeys.add(work.target_id);
    }
  }

  // A failed restore passes its stage to removal. The removal must stop the VM first.
  const removals = await readOpenRemovals(db);

  const stages = removals.flatMap(
    (work) => RemovalStages.safeParse(work.params).data?.stages ?? [],
  );

  // the working disk of a set move's checkpoint replay lives as long as its ticket
  const replays = await db
    .selectFrom('move_tickets')
    .select('id')
    .where('kind', '=', 'set')
    .where('checkpoints', '>', 0)
    .execute();

  return {
    impIds: new Set([
      ...imps.map((imp) => imp.id),
      ...replays.map((ticket) => toReplayDiskId(ticket.id)),
    ]),
    checkpointIds,
    imageDigests,
    artifactKeys,
    templateKeys,
    openOperationIds: new Set([...open.map((row) => row.id), ...stages]),
  };
}
