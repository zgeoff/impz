import { getErrorMessage } from '@impz/shared';
import { MOVING_RETRY_AFTER_S } from '../../platform/errors/build-not-found-error';
import { isImpdError } from '../../platform/errors/impd-error';
import { buildErrorPage } from '../../platform/http/proxy/build-error-page';

export function buildWakeErrorPage(name: string, error: unknown): Response {
  if (isImpdError(error, 'NOT_FOUND')) {
    return buildErrorPage(404, `There is no imp named ${name}.`);
  }

  const reason = getErrorMessage(error);
  const page = buildErrorPage(503, `${name} could not wake: ${reason}`);

  if (isImpdError(error, 'MOVING')) {
    page.headers.set('retry-after', String(MOVING_RETRY_AFTER_S));
  }

  return page;
}
