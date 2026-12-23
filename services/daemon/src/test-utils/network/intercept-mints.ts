import type { FakeGitHub } from '@zgeoff/testing/github';

// Hands each installation token that GitHub grants to the test, which answers the client in its
// place. A request that the fake refuses keeps the fake's refusal, so a staged answer never hides a
// request that GitHub would not take.
export function interceptMints(
  github: Pick<FakeGitHub, 'intercept'>,
  handle: (granted: Response) => Response | Promise<Response>,
): void {
  github.intercept(async (request, answer) => {
    const response = await answer();

    return new URL(request.url).pathname.endsWith('/access_tokens') && response.status === 201
      ? handle(response)
      : response;
  });
}
