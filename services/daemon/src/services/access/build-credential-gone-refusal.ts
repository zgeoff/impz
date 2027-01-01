import { buildRefused } from '../../core/tables/refused';

export function buildCredentialGoneRefusal() {
  return buildRefused('UNAUTHORIZED', 'the token behind this call was removed');
}
