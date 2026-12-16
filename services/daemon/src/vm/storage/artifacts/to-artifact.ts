import * as z from 'zod';
import type { ArtifactRow } from '../../../platform/db/artifact-row';
import { PartNameSchema } from './part-name-schema';
import type { Artifact } from './types';

const PartsSchema = z.array(PartNameSchema);
const MetaSchema = z.json();

export function toArtifact(row: Readonly<ArtifactRow>): Artifact {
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
