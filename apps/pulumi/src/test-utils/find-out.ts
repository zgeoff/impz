import * as z from 'zod';

const recordSchema = z.record(z.string(), z.unknown());

export function findOut(outs: unknown, key: string): unknown {
  return recordSchema.safeParse(outs).data?.[key];
}
