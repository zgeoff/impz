import * as z from 'zod';

export const ArtifactKindSchema = z.enum([
  'image',
  'template',
  'checkpoint',
  'sleep',
  'boot-template',
  'move-disk',
  'system-drive',
  'checkpoint-history',
]);
