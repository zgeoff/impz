import * as z from 'zod';
import { PublishedEntrySchema } from './published-entry-schema';

// what a publish's upload step hands to its index step
export const UploadResultSchema = z.object({ entries: z.array(PublishedEntrySchema) });
