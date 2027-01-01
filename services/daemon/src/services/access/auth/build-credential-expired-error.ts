import type { Principal } from '../../../api/types';
import { buildForbiddenError } from '../../../core/errors/build-not-found-error';
import { describeExpired } from '../principal/describe-expired';

export function buildCredentialExpiredError(
  principal: Readonly<Pick<Principal, 'kind' | 'display'>>,
) {
  return buildForbiddenError(describeExpired(principal));
}
