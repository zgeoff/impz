import * as z from 'zod';

// A restored imp keeps its ID, which names the folder of its disk on the host
export const SavedImpIDSchema = z
  .string()
  .regex(/^[\w-]+$/u, { error: 'is not an ID that can name a folder' });
