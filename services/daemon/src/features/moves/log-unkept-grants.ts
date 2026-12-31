import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SkippedGrant } from '../../services/secrets-and-grants/grants/types';

export function logUnkeptGrants(impName: string, unkept: readonly SkippedGrant[]): void {
  const log = getImpdLogger('move').with({ imp: impName });

  for (const grant of unkept) {
    log.warning('grant {secretName} not kept: {reason}', {
      secretName: grant.secret,
      reason: grant.reason,
    });
  }
}
