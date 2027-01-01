import { defineOperation } from '@impz/durable';
import type { DurableTransaction, JsonValue } from '@impz/durable';
import * as z from 'zod';

const AskSchema = z.strictObject({
  isDryRun: z.boolean(),
  isOrphans: z.boolean(),
  isSecretFiles: z.boolean(),
  isRemoveSecretFiles: z.boolean(),
});

export type CleanUpAsk = z.infer<typeof AskSchema>;

// Cleans up the storage, and answers with the report. It starts no cleaner once `signal` is aborted.
type Clean = (ask: CleanUpAsk, signal: AbortSignal) => Promise<JsonValue>;

// Stored with what its caller asked for, so a clean-up that a restart cut runs again, and its report
// is there for whoever asks later.
export function createCleanUpOperation(clean: Clean) {
  const definition = defineOperation<CleanUpAsk, DurableTransaction>({
    kind: 'host.clean-up',

    // the start of impd opens the storage first
    isRecoveryDeferred: true,
    parseParams: (value) => AskSchema.parse(value),
    steps: {
      clean: {
        onRestart: 'rerun',
        run: async (ctx) => ({ result: await clean(ctx.params, ctx.signal) }),
      },
    },
  });

  return { definition };
}
