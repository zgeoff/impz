import { buildStatusError } from './build-status-error';

// An oRPC link reads any answer below 400 as the call's output, so a redirect that the client
// did not follow would pass for a call that impd ran.
export async function requireNoRedirect(response: Response): Promise<void> {
  // A browser hides a redirect it did not follow: the answer's type says so, and its status is 0.
  if (response.type === 'opaqueredirect') {
    throw buildStatusError('UNEXPECTED_ANSWER', {
      status: response.status,
      message: 'impd answered with a redirect',
    });
  }

  if (response.status < 300 || response.status >= 400) {
    return;
  }

  await response.body?.cancel();

  throw buildStatusError('UNEXPECTED_ANSWER', {
    status: response.status,
    message: `impd answered with ${String(response.status)}`,
  });
}
