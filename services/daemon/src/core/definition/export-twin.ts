import type { EgressPolicy } from '@impz/api';
import { checkpointsCopyPart, listCheckpoints } from '../../platform/db/checkpoint-record';
import { grantsCopyPart, listGrantNames } from '../../platform/db/create-checked-grant';
import { countLiveCopyLeases, leasesCopyPart } from '../../platform/db/leases-copy-part';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { ImpdError } from '../../platform/errors/impd-error';
import type { defineCopyPart } from './define-copy-part';
import { exportImp } from './export-imp';
import { toImpDefinition } from './to-imp-definition';
import type { Left } from './types';

export async function exportTwin(
  db: ImpDatabase,
  imp: ImpRecord,
  policy: EgressPolicy | undefined,
) {
  const carried = policy === undefined ? null : pickCopyPolicy('twin', policy);
  const exposure = pickCopyExposure('twin', imp.publicAuth !== null);
  const parts = carried === null ? {} : { 'network-policy': carried };

  const omissions = await Promise.all([
    readTwinOmission(checkpointsCopyPart, () => listCheckpoints(db, imp.id)),
    readTwinOmission(grantsCopyPart, () => listGrantNames(db, imp.id)),
    readTwinOmission(leasesCopyPart, () => countLiveCopyLeases(db, imp.id)),
  ]);

  const left = [exposure.left, ...omissions].filter((entry) => entry !== null);

  return exportImp('twin', toImpDefinition(imp, []), parts, left);
}

async function readTwinOmission(
  part: ReturnType<typeof defineCopyPart>,
  readEntries: () => Promise<number | readonly unknown[]>,
): Promise<Left | null> {
  if (part.rules.twin === 'silent') {
    return null;
  }

  const entries = await readEntries();

  const count = typeof entries === 'number' ? entries : entries.length;
  const value = count > 0 ? count : null;
  const choice = part.pick('twin', value);

  if (choice.kind === 'refuse' || choice.value !== null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `A fork cannot bring the source’s ${part.name}.`,
    });
  }

  return choice.kind === 'drop'
    ? { what: part.name, why: 'A fork leaves them on its source.' }
    : null;
}
