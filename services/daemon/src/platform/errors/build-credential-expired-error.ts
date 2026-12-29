import { describeExpired } from '../../services/access/principal/describe-expired';
import type { Principal } from '../caller/types';
import { buildForbiddenError } from './build-not-found-error';

export function buildCredentialExpiredError(
  principal: Readonly<Pick<Principal, 'kind' | 'display'>>,
) {
  return buildForbiddenError(describeExpired(principal));
}
