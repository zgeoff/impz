import * as z from 'zod';

// The create as its caller asked for it. A retry must match it, and the steps read the imp's row.
export const CreateParamsSchema = z.record(z.string(), z.json());
