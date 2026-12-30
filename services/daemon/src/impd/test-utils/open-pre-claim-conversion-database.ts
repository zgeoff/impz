import { Database } from 'bun:sqlite';
import { openDatabase } from '../../platform/db/open-database';
import { REGISTERED_MIGRATIONS } from '../registered-migrations';

const PREDECESSOR_MIGRATIONS = Object.fromEntries(
  Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name <= '089_add_guest_services'),
);

export function openPreClaimConversionDatabase(now: () => number) {
  return openDatabase(new Database(':memory:'), now, undefined, PREDECESSOR_MIGRATIONS);
}
