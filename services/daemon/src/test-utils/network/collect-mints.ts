import type { FakeGitHub } from '@zgeoff/testing/github';

// The requests for an installation token, in the order they reached the fake
export function collectMints(requests: FakeGitHub['requests']): FakeGitHub['requests'] {
  return requests.filter(
    (request) => request.method === 'POST' && /^[^?]*\/access_tokens(?:\?|$)/u.test(request.path),
  );
}
