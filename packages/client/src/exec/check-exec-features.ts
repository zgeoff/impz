import { ORPCError } from '@orpc/client';
import { readErrorStatus } from '../connection/read-error-status';
import { MissingFeatureError, requireFeatures } from '../features/require-features';
import type { FeatureNeeds, FeatureSource } from '../features/require-features';
import type { ExecOutcome } from './open-exec-session';

const CHECK_TIMEOUT_MS = 5000;

export async function checkExecFeatures(
  rpc: FeatureSource,
  needs: FeatureNeeds,
): Promise<ExecOutcome | null> {
  try {
    await requireFeatures(rpc, needs, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });

    return null;
  } catch (error) {
    return buildRefusal(error, readErrorStatus(error));
  }
}

function buildRefusal(error: unknown, status: number | undefined): ExecOutcome {
  if (error instanceof MissingFeatureError) {
    const detail = `this impd ${error.gap} and would ${error.outcome}`;

    return {
      kind: 'failed',
      code: 'PRECONDITION_FAILED',
      message: `nothing was started: ${detail}`,
      data: { reason: 'impd_outdated', detail },
    };
  }

  // Any answer from impd, or from a proxy in front of it, is an ORPCError;
  // no answer is a TypeError or a timeout.
  if (error instanceof ORPCError && status === 401) {
    return { kind: 'unauthorized' };
  }

  if (error instanceof ORPCError) {
    return {
      kind: 'failed',
      code: null,
      message: `impd answered the feature check with ${String(status)}; nothing was started`,
    };
  }

  const detail = error instanceof Error ? error.message : String(error);

  return { kind: 'unreachable', detail: `feature check: ${detail}` };
}
