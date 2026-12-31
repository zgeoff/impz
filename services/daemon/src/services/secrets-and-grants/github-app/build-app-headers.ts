import type { MintFailure } from './installation-tokens';
import { buildFailure } from './parse-mint-answer';
import { signAppJwt } from './sign-app-jwt';

// The headers of a request as the App, signed with its key; a failure when the key can't sign
export function buildAppHeaders(
  privateKey: string,
  clientId: string,
  nowMs: number,
): Headers | MintFailure {
  let jwt: string;

  try {
    jwt = signAppJwt(privateKey, clientId, nowMs);
  } catch {
    return buildFailure(
      null,
      'impd could not sign with the private key',
      'could not sign with the private key',
    );
  }

  return new Headers({
    authorization: `Bearer ${jwt}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  });
}
