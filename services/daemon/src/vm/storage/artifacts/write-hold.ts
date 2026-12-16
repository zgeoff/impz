import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { Hold, HoldArtifactResult } from './types';
import { writeHolder } from './write-holder';
import { writeTag } from './write-tag';

export function writeHold(
  trx: ImpTransaction,
  artifactId: string,
  by: Hold,
): Promise<HoldArtifactResult> {
  return 'holder' in by
    ? writeHolder(trx, artifactId, by.holder)
    : writeTag(trx, artifactId, by.tag, by.detail);
}
