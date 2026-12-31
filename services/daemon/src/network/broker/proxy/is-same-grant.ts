import { isSameGrantScope } from '../../../services/secrets-and-grants/grants/is-same-grant-scope';
import type { GrantedRule } from '../../../services/secrets-and-grants/storage/types';

// A replaced secret with the same binding keeps its generation, and gets a new value file.
export function isSameGrant(before: Readonly<GrantedRule>, after: Readonly<GrantedRule>): boolean {
  return (
    before.secretName === after.secretName &&
    before.generation === after.generation &&
    before.valueFile === after.valueFile &&
    isSameGrantScope(before.scope, after.scope) &&
    JSON.stringify(before.filter) === JSON.stringify(after.filter)
  );
}
