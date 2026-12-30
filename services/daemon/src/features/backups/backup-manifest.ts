import { GuestArchSchema, ImageSourceSchema } from '@impz/api';
import * as z from 'zod';
import type { Json } from '../../core/tables/types';
import { SavedImpIDSchema } from './saved-imp-id-schema';
import { TreePathSchema } from './tree-path-schema';

const JsonSchema: z.ZodType<Json> = z.json();

const SavedDiskSchema = z
  .object({
    id: z.string().min(1),

    // each disk is alone in a folder, since restic restores a folder at a time
    path: TreePathSchema,
    origin: z.string().nullable(),
    wasPending: z.boolean(),
    diskBytes: z.int().nonnegative(),

    // what the disk takes up, which a restore needs room for; a disk is mostly holes
    usedBytes: z.int().nonnegative(),
    createdAtMs: z.int().nonnegative(),
  })
  .readonly();

const SavedImpSchema = z
  .object({
    id: SavedImpIDSchema,
    copy: JsonSchema,
    state: z.string(),
    isSynced: z.boolean(),
    disk: SavedDiskSchema,
    files: z.array(SavedDiskSchema).readonly(),
  })
  .readonly();

const ExcludedSchema = z
  .object({ id: z.string(), project: z.string().nullable(), name: z.string() })
  .readonly();

const SkippedSchema = ExcludedSchema.unwrap().extend({ why: z.string() }).readonly();

const HostPartSchema = z
  .object({ value: JsonSchema, files: z.array(SavedDiskSchema).readonly() })
  .readonly();

export const BackupManifestSchema = z
  .object({
    version: z.literal(2),
    imps: z.array(SavedImpSchema).readonly(),
    excluded: z.array(ExcludedSchema).readonly(),
    skipped: z.array(SkippedSchema).readonly(),
    hostParts: z.record(z.string(), HostPartSchema).readonly(),
    database: z
      .object({ path: TreePathSchema, sizeBytes: z.int().nonnegative() })
      .readonly()
      .nullable(),
  })
  .readonly();

export type BackupManifest = z.infer<typeof BackupManifestSchema>;

export type SavedImp = BackupManifest['imps'][number];

export type SavedDisk = z.infer<typeof SavedDiskSchema>;

export type HostPart = z.infer<typeof HostPartSchema>;

const SavedImageSchema = z
  .object({
    filesID: z.string(),
    name: z.string(),
    ref: z.string(),
    digest: z.string(),
    source: ImageSourceSchema,
    sourceImp: z.string().nullable(),
    arch: GuestArchSchema,
    sizeBytes: z.int(),
  })
  .readonly();

// the value of the host part of images
export const SavedImagesSchema = z.array(SavedImageSchema).readonly();

export type SavedImage = z.infer<typeof SavedImageSchema>;
