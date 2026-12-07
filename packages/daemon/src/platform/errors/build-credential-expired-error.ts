import { describeExpired } from '../principal/describe-expired';
import type { Principal } from '../principal/types';
import { buildForbiddenError } from './build-not-found-error';

export function buildCredentialExpiredError(
  principal: Readonly<Pick<Principal, 'kind' | 'display'>>,
) {
  return buildForbiddenError(describeExpired(principal));
}
