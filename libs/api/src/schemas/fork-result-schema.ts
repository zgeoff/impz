import * as z from 'zod';
import { ImpSchema } from './imp-schema';

// something that the fork didn't get from its source, such as a grant
const LeftSchema = z.object({ what: z.string(), why: z.string() });

export const ForkResultSchema = ImpSchema.extend({ left: z.array(LeftSchema).readonly() });

export type ForkResult = z.infer<typeof ForkResultSchema>;
