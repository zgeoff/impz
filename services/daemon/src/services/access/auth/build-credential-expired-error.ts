import type { Principal } from '../../../api/types';
import { buildForbiddenError } from '../../../platform/errors/build-not-found-error';
import { describeExpired } from '../principal/describe-expired';

export function buildCredentialExpiredError(
  principal: Readonly<Pick<Principal, 'kind' | 'display'>>,
) {
  return buildForbiddenError(describeExpired(principal));
}
