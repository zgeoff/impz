import { formatImpRef, parseImpRef } from '@impz/api';
import { buildBuilderError } from '../../platform/errors/build-not-found-error';
import { collectChangedImps } from './collect-changed-imps';
import type { CallAccessReaders, CallAccessRequest } from './types';

export async function requireMutableCallTargets(
  call: CallAccessRequest,
  readImp: CallAccessReaders['readImp'],
): Promise<void> {
  for (const text of collectChangedImps(call)) {
    const ref = parseImpRef(text);
    const imp = ref === null ? undefined : await readImp(ref);

    if (imp?.kind === 'builder') {
      throw buildBuilderError(formatImpRef(imp));
    }
  }
}
