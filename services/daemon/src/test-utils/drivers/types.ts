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
  'removeDisk',
  'openStage',
  'start',
  'sweep',
]);

export type DiskCall = z.infer<typeof DiskCallSchema>;

export type DiskCut = 'before' | 'cloned' | 'saved' | 'after';

export type DiskFixture = Resource['kind'];

export interface RestoreTrial {
  readonly cut: string;
  readonly variant:
    | 'normal'
    | 'cancel'
    | 'cancel-sleep'
    | 'cancel-stop'
    | 'fail'
    | 'sleep'
    | 'stop'
    | 'lost'
    | 'reset'
    | 'confirmed'
    | 'running-loss'
    | 'stage-failure'
    | 'refused'
    | 'parked'
    | 'cleanup';
  readonly second?: string;
  readonly state: 'running' | 'stopped' | 'error' | 'sleeping';
  readonly terminal?: boolean;
  readonly failBoot?: boolean;
  readonly survive?: boolean;
  readonly child?: 'succeeded' | 'failed' | 'none';
  readonly attempts?: number;
}

export const RestoreSeed = z.object({
  imp: z.string(),
  checkpoint: z.string(),
  vmId: z.string().nullable(),
  attachment: z.object({ netns: z.string().nullable(), tap: z.string().nullable() }).optional(),
});
