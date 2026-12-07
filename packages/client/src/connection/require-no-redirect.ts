import { buildStatusError } from './build-status-error';

// An oRPC link reads any answer below 400 as the call's output, so a redirect that the client
// did not follow would pass for a call that impd ran.
export async function requireNoRedirect(response: Response): Promise<void> {
  if (response.status < 300 || response.status >= 400) {
    return;
  }

  await response.body?.cancel();

  throw buildStatusError('UNEXPECTED_ANSWER', {
    status: response.status,
    message: `impd answered with ${String(response.status)}`,
  });
}
