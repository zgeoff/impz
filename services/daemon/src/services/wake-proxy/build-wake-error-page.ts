import { getErrorMessage } from '@impz/shared';
import { isRecord } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import { buildNotFoundPage, buildRoutePage } from './build-route-page';
import type { ImpRoute } from './types';

// Takes the refusal of a wake, or the error that it threw.
export function buildWakeErrorPage(
  route: Pick<ImpRoute, 'label' | 'visitor'>,
  failure: unknown,
): Response {
  const refusal = isRefused(failure) ? failure : null;

  if (refusal?.code === 'NOT_FOUND') {
    return buildNotFoundPage(route);
  }

  const reason = refusal === null ? getErrorMessage(failure) : refusal.message;

  return buildRoutePage(route, 503, `${route.label} could not wake: ${reason}`, {
    ...(refusal !== null && { retryAfterS: pickRetryAfterS(refusal.data) }),
  });
}

const CLAIM_RETRY_AFTER_S = 30;

function pickRetryAfterS(data: unknown): number {
  const seconds = isRecord(data) ? data['retryAfterS'] : undefined;

  return typeof seconds === 'number' ? seconds : CLAIM_RETRY_AFTER_S;
}
