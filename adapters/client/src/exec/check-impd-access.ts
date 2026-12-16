import { ORPCError } from '@orpc/client';
import { readErrorStatus } from '../connection/read-error-status';
import type { FeatureSource } from '../features/require-features';

export type ImpdAccess = 'unauthorized' | 'unreachable' | 'reachable';

const CHECK_TIMEOUT_MS = 5000;

// Bun's client reports no HTTP status for a refused upgrade, so this asks
// `/rpc`, which checks the same token.
export async function checkImpdAccess(rpc: Pick<FeatureSource, 'system'>): Promise<ImpdAccess> {
  try {
    await rpc.system.features(undefined, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });

    return 'reachable';
  } catch (error) {
    if (!(error instanceof ORPCError)) {
      return 'unreachable';
    }

    return readErrorStatus(error) === 401 ? 'unauthorized' : 'reachable';
  }
}
