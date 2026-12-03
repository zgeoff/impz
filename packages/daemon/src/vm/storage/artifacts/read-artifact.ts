import * as z from 'zod';
import type { DB } from '../../../platform/db/db';
import type { ImpQueries } from '../../../platform/db/open-database';
import { toStoredTag } from './to-stored-tag';
import type { Artifact, Tag } from './types';

export async function readArtifact(db: ImpQueries, id: string): Promise<Artifact | undefined> {
  const row = await db.selectFrom('artifacts').selectAll().where('id', '=', id).executeTakeFirst();

  return row === undefined ? undefined : toArtifact(row);
}

// the `ready` artifact that a tag names
export async function readTaggedArtifact(db: ImpQueries, tag: Tag): Promise<Artifact | undefined> {
  const stored = toStoredTag(tag);

  const row = await db
    .selectFrom('artifact_tags')
    .innerJoin('artifacts', 'artifacts.id', 'artifact_tags.artifact_id')
    .selectAll('artifacts')
    .where('artifact_tags.scope', '=', stored.scope)
    .where('artifact_tags.name', '=', stored.name)
    .where('artifacts.state', '=', 'ready')
    .executeTakeFirst();

  return row === undefined ? undefined : toArtifact(row);
}

const PartsSchema = z.array(z.enum(['disk', 'config', 'vmstate', 'mem']));
const MetaSchema = z.json();

function toArtifact(row: Readonly<DB['artifacts']>): Artifact {
  return {
    id: row.id,
    kind: row.kind,
    origin: row.origin_imp_id === null ? null : { impId: row.origin_imp_id },
    parentId: row.parent_id,
    storageKey: row.storage_key,
    digest: row.digest,
    sealError: row.seal_error,
    sourceDigest: row.source_digest,
    state: row.state,
    parts: PartsSchema.parse(JSON.parse(row.parts)),
    meta: row.meta === null ? null : MetaSchema.parse(JSON.parse(row.meta)),
    sizeBytes: row.size_bytes,
    createdAt: new Date(row.created_at),
    lastUsedAt: new Date(row.last_used_at),
  };
}
