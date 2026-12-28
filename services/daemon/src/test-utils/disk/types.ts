import * as z from 'zod';

export const ResourceSchema = z.object({
  kind: z.enum(['stand-in', 'xfs', 'zfs', 'stub-zfs']),
  directory: z.string(),
  dataDir: z.string(),
  root: z.string().nullable(),
});

export type Resource = z.infer<typeof ResourceSchema>;

export const DiskCallSchema = z.enum([
  'stageDisk',
  'swapDisk',
  'dropStage',
  'createDisk',
  'growDisk',
  'captureDisk',
  'commitStage',
  'removeFiles',
  'markMemoryUsed',
  'clearMemoryMark',
  'resolveDisk',
  'readDiskBytes',
  'isMemoryUsed',
  'readRoom',
]);

export type DiskCall = z.infer<typeof DiskCallSchema>;

export type DiskFixture = Resource['kind'];
