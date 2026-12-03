import * as z from 'zod';

const StoredTagSchema = z.object({ scope: z.string(), name: z.string() });

export const TagsAnnotationSchema = z.array(StoredTagSchema);
