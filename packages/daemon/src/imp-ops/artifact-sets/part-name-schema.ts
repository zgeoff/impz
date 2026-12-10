import * as z from 'zod';

export const PartNameSchema = z.enum(['disk', 'vmstate', 'mem']);
