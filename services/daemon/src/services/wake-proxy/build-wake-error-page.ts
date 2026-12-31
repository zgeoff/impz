import { getErrorMessage } from '@impz/shared';
import { isRecord } from '@zgeoff/std';
import { ImpClaimError } from '../../core/claims/imp-claim-error';
import { isImpdError } from '../../platform/errors/impd-error';
import type { ImpRoute } from '../../platform/http/proxy/types';
import { buildNotFoundPage, buildRoutePage } from './build-route-page';

export function buildWakeErrorPage(
  route: Pick<ImpRoute, 'label' | 'visitor'>,
  error: unknown,
): Response {
  if (isImpdError(error, 'NOT_FOUND')) {
    return buildNotFoundPage(route);
  }

  return buildRoutePage(route, 503, `${route.label} could not wake: ${getErrorMessage(error)}`, {
    ...(error instanceof ImpClaimError && { retryAfterS: pickRetryAfterS(error.data) }),
  });
}

const CLAIM_RETRY_AFTER_S = 30;

function pickRetryAfterS(data: unknown): number {
  const seconds = isRecord(data) ? data['retryAfterS'] : undefined;

  return typeof seconds === 'number' ? seconds : CLAIM_RETRY_AFTER_S;
}
