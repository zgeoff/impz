import type { GuestArch, ImageSource } from '@impz/api';
import * as z from 'zod';
import type { ImpQueries } from './open-database';

// An image in the API is one name of an `image` or `template` artifact. Two names of one artifact
// are two images with one id.
export interface ImageRecord {
  readonly id: string;
  readonly name: string;
  readonly ref: string;

  // the registry's digest or the build hash, which a move carries; never the artifact's identity
  readonly digest: string;
  readonly receivedDigest: string | null;
  readonly source: ImageSource;
  readonly arch: GuestArch;

  readonly sourceImp: string | null;

  // the ID of the imp a template was made from; null for an image, and for a template whose source
  // the upgrade could not find
  readonly sourceImpID: string | null;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly isPinned: boolean;

  // the name the artifact's files go by on the backend
  readonly storageKey: string;
}

// An image this host does not hold, which an imp that a move brought with its whole disk still
// names: the imp records its name and digest, and is checked against its architecture.
export interface AbsentImage {
  readonly kind: 'absent';
  readonly name: string;
  readonly digest: string;
  readonly arch: GuestArch;
}

// The artifact of an image or a template, with no name: an imp holds the artifact it was cloned
// from after that artifact has lost its name.
export interface ImageArtifactRecord {
  readonly id: string;
  readonly kind: 'image' | 'template';
  readonly storageKey: string;
  readonly digest: string;
  readonly receivedDigest: string | null;
  readonly ref: string;
  readonly source: ImageSource;
  readonly arch: GuestArch;
  readonly sourceImp: string | null;
  readonly sourceImpID: string | null;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly lastUsedAt: Date;
  readonly isPinned: boolean;
}

const TemplateMetaSchema = z.object({ sourceImp: z.string().optional() });

export function selectImageArtifacts(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .innerJoin('image_file_metadata', 'image_file_metadata.files_id', 'artifacts.id')
    .select((eb) => [
      'artifacts.id',
      'artifacts.kind',
      'artifacts.storage_key',
      'artifacts.meta',
      'artifacts.origin_imp_id',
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
  readonly meta: string | null;
  readonly origin_imp_id: string | null;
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
  const meta = row.meta === null ? {} : TemplateMetaSchema.parse(JSON.parse(row.meta));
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
    sourceImp: meta.sourceImp ?? row.origin_imp_id,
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
    sourceImp: artifact.sourceImp,
    sourceImpID: artifact.sourceImpID,
    sizeBytes: artifact.sizeBytes,
    createdAt: new Date(row.named_at),
    isPinned: artifact.isPinned,
    storageKey: artifact.storageKey,
  };
}
