import type { GuestArch } from '@impz/api';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImageArtifactRecord, ImageRecord } from '../../services/images/types';

export type { AbsentImage, ImageArtifactRecord, ImageRecord } from '../../services/images/types';

export function selectImageArtifacts(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .innerJoin('image_file_metadata', 'image_file_metadata.files_id', 'artifacts.id')
    .select((eb) => [
      'artifacts.id',
      'artifacts.kind',
      'artifacts.storage_key',
      'artifacts.size_bytes',
      'artifacts.created_at',
      'image_file_metadata.digest',
      'image_file_metadata.received_digest',
      'image_file_metadata.ref',
      'image_file_metadata.arch',
      'image_file_metadata.source_imp_id',
      'image_file_metadata.last_used_at',
      eb
        .exists(
          eb
            .selectFrom('file_holds')
            .select('file_holds.artifact_id')
            .whereRef('file_holds.artifact_id', '=', 'artifacts.id')
            .where('file_holds.holder', 'like', 'pin:%'),
        )
        .as('is_pinned'),
    ])
    .where('artifacts.kind', 'in', ['image', 'template'])
    .where('artifacts.state', '=', 'ready');
}

export function selectNamedImages(db: ImpQueries) {
  return selectImageArtifacts(db)
    .innerJoin('file_holds as named', 'named.artifact_id', 'artifacts.id')
    .innerJoin('image_names', 'image_names.name', 'named.label')
    .select([
      'image_names.name',
      'image_names.ref as name_ref',
      'image_names.created_at as named_at',
    ])
    .where('named.holder', '=', 'images');
}

interface ImageArtifactRow {
  readonly id: string;
  readonly kind: string;
  readonly storage_key: string;
  readonly size_bytes: number;
  readonly created_at: number;
  readonly is_pinned: unknown;
  readonly digest: string;
  readonly received_digest: string | null;
  readonly ref: string;
  readonly arch: GuestArch;
  readonly source_imp_id: string | null;
  readonly last_used_at: number;
}

interface NamedImageRow extends ImageArtifactRow {
  readonly name: string;
  readonly name_ref: string;
  readonly named_at: number;
}

export function resolveImageArtifactRecord(row: Readonly<ImageArtifactRow>): ImageArtifactRecord {
  const kind = row.kind === 'template' ? 'template' : 'image';

  return {
    id: row.id,
    kind,
    storageKey: row.storage_key,
    digest: row.digest,
    receivedDigest: row.received_digest,
    ref: row.ref,
    source: kind === 'template' ? 'imp' : 'oci',
    arch: row.arch,
    sourceImpID: row.source_imp_id,
    sizeBytes: row.size_bytes,
    createdAt: new Date(row.created_at),
    lastUsedAt: new Date(row.last_used_at),
    isPinned: Boolean(row.is_pinned),
  };
}

export function toImageRecord(row: Readonly<NamedImageRow>): ImageRecord {
  const artifact = resolveImageArtifactRecord(row);

  return {
    id: artifact.id,
    name: row.name,
    ref: row.name_ref,
    digest: artifact.digest,
    receivedDigest: artifact.receivedDigest,
    source: artifact.source,
    arch: artifact.arch,
    sourceImpID: artifact.sourceImpID,
    sizeBytes: artifact.sizeBytes,
    createdAt: new Date(row.named_at),
    isPinned: artifact.isPinned,
    storageKey: artifact.storageKey,
  };
}
