import * as z from 'zod';

export const PartNameSchema = z.enum(['disk', 'config', 'vmstate', 'mem']);
