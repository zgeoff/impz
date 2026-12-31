import { writeUnknownBootRow } from '../../../platform/db/list-cold-boots';
import { removeIdentityReset } from '../../../platform/db/list-imps';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { writeWakeRunning } from './write-wake-running';
import type { WakeRunning } from './write-wake-running';

interface ClaimedGuest extends WakeRunning {
  readonly bootId: string;
}

// What the claim step commits: the running row, and the boot. The claim gave the guest the identity
// that its image's first boot would have, so the same commit takes the pending reset away, and no
// later cold boot resets the identity a second time.
export async function writeClaimedGuest(
  trx: ImpTransaction,
  claimed: Readonly<ClaimedGuest>,
): Promise<void> {
  await writeWakeRunning(trx, { ...claimed, restoredFrom: 'fork' });
  await writeUnknownBootRow(trx, claimed.params.impId, claimed.bootId, new Date(claimed.at));
  await removeIdentityReset(trx, claimed.params.impId);
}
