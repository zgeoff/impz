import * as z from 'zod';

export const AnnotationsSchema = z.record(z.string(), z.string());
