import * as z from 'zod';

export const CheckpointLabelSchema = z.string().min(1).max(64);
