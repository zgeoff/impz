import { GuestArchSchema, ImageSourceSchema } from '@impz/api';
import type { GuestArch, ImageSource } from '@impz/api';
import { sql } from 'kysely';
import * as z from 'zod';
import { readHostGuestArch } from '../arch/read-host-guest-arch';
import type { ImpQueries } from './open-database';

// An image in the API is one name tag of an `image` or `template` artifact. Two names of one
// artifact are two images with one id.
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

  // the ID of the imp a template was made from; null for an image, and for a template made before
  // impd recorded it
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

const ImageMetaSchema = z.object({
  ref: z.string().optional(),
  source: ImageSourceSchema.optional(),
  arch: GuestArchSchema.optional(),
  receivedDigest: z.string().optional(),
  sourceImp: z.string().optional(),
  sourceImpID: z.string().optional(),
});

export const RECEIVED_DIGEST_COLUMN = sql`json_extract(artifacts.meta, '$.receivedDigest')`;

export function selectImageArtifacts(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .leftJoin('image_file_metadata', 'image_file_metadata.files_id', 'artifacts.id')
    .select((eb) => [
      'artifacts.id',
      'artifacts.kind',
      'artifacts.storage_key',
      'artifacts.source_digest',
      'artifacts.meta',
      'artifacts.origin_imp_id',
      'artifacts.size_bytes',
      'artifacts.created_at',
      'artifacts.last_used_at',
      'image_file_metadata.ref as file_ref',
      'image_file_metadata.arch as file_arch',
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

export function selectImageTags(db: ImpQueries) {
  return selectImageArtifacts(db)
    .innerJoin('artifact_tags', 'artifact_tags.artifact_id', 'artifacts.id')
    .select([
      'artifact_tags.name as tag_name',
      'artifact_tags.ref as tag_ref',
      'artifact_tags.created_at as tag_created_at',
    ])
    .where('artifact_tags.scope', '=', 'images')
    .where('artifact_tags.alias_of', 'is', null);
}

interface ImageArtifactRow {
  readonly id: string;
  readonly kind: string;
  readonly storage_key: string;
  readonly source_digest: string | null;
  readonly meta: string | null;
  readonly origin_imp_id: string | null;
  readonly size_bytes: number;
  readonly created_at: number;
  readonly last_used_at: number;
  readonly is_pinned: unknown;
  readonly file_ref: string | null;
  readonly file_arch: string | null;
}

interface ImageTagRow extends ImageArtifactRow {
  readonly tag_name: string;
  readonly tag_ref: string | null;
  readonly tag_created_at: number | null;
}

function parseMeta(meta: string | null) {
  return meta === null ? {} : ImageMetaSchema.parse(JSON.parse(meta));
}

export function resolveImageArtifactRecord(row: Readonly<ImageArtifactRow>): ImageArtifactRecord {
  const meta = parseMeta(row.meta);

  return {
    id: row.id,
    kind: row.kind === 'template' ? 'template' : 'image',
    storageKey: row.storage_key,
    digest: row.source_digest ?? row.storage_key,
    receivedDigest: meta.receivedDigest ?? null,
    ref: row.file_ref ?? meta.ref ?? '',
    source: meta.source ?? (row.kind === 'template' ? 'imp' : 'oci'),
    arch:
      row.file_arch === null
        ? (meta.arch ?? readHostGuestArch())
        : GuestArchSchema.parse(row.file_arch),
    sourceImp: meta.sourceImp ?? row.origin_imp_id,
    sourceImpID: meta.sourceImpID ?? null,
    sizeBytes: row.size_bytes,
    createdAt: new Date(row.created_at),
    lastUsedAt: new Date(row.last_used_at),
    isPinned: Boolean(row.is_pinned),
  };
}

export function toImageRecord(row: Readonly<ImageTagRow>): ImageRecord {
  const artifact = resolveImageArtifactRecord(row);

  return {
    id: artifact.id,
    name: row.tag_name,
    ref: row.tag_ref ?? artifact.ref,
    digest: artifact.digest,
    receivedDigest: artifact.receivedDigest,
    source: artifact.source,
    arch: artifact.arch,
    sourceImp: artifact.sourceImp,
    sourceImpID: artifact.sourceImpID,
    sizeBytes: artifact.sizeBytes,
    createdAt: new Date(row.tag_created_at ?? row.created_at),
    isPinned: artifact.isPinned,
    storageKey: artifact.storageKey,
  };
}
