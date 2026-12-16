import { HostKeySchema } from '@impz/api';
import { z } from 'zod';

// The lines that the peer fetch bench's processes write, in the order they write them.
export const PEER_BENCH_MESSAGES = {
  // the receiver's key, which the sender trusts
  receiverKey: z.object({ issuer: z.string(), key: HostKeySchema }),

  // the sender's key, which the receiver trusts, and what the receiver reads with
  senderReady: z.object({
    url: z.string(),
    issuer: z.string(),
    key: HostKeySchema,
    ticket: z.string(),
  }),
  fetched: z.object({ seconds: z.number(), peakRssMiB: z.number() }),
  served: z.object({ peakRssMiB: z.number() }),
};
