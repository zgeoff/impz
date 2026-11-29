import { ImpdError } from '../../platform/errors/impd-error';
import type { ImpHttpsConfig } from '../imps-config';

export function requireFreeName(https: ImpHttpsConfig | null, name: string | undefined): void {
  if (https === null || https.apiHost === https.domain || name === undefined) {
    return;
  }

  const reserved = https.apiHost.slice(0, -(https.domain.length + 1));

  if (name === reserved) {
    throw new ImpdError('BAD_REQUEST', {
      message: `imp name ${name} is taken: ${https.apiHost} serves impd's API and dashboard (IMP_API_HOST), so an imp named ${name} would share its host`,
    });
  }
}
