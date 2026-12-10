import type { GrantedRule } from '../../../platform/db/create-checked-grant';

// A github-app grant covers every repo of the installation, so its scope is the same on both reads.
// A replaced secret with the same binding keeps its generation, and gets a new value file.
export function isSameGrant(before: Readonly<GrantedRule>, after: Readonly<GrantedRule>): boolean {
  return (
    before.secretName === after.secretName &&
    before.generation === after.generation &&
    before.valueFile === after.valueFile &&
    JSON.stringify(before.filter) === JSON.stringify(after.filter)
  );
}
