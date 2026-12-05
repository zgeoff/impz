import type { AuthAnswer, Authenticator } from './types';

// Takes the first answer that is not `absent`, and answers `absent` when every authenticator does.
export async function runAuthenticators(
  request: Request,
  authenticators: readonly Authenticator[],
): Promise<AuthAnswer> {
  for (const authenticator of authenticators) {
    const answer = await authenticator.authenticate(request);

    if (answer.kind !== 'absent') {
      return answer;
    }
  }

  return { kind: 'absent' };
}
