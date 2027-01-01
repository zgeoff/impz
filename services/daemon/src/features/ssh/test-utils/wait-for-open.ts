import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';

// what an open gave, for a test whose open must not be refused
export async function waitForOpen<T>(opening: Promise<T | Refused>): Promise<T> {
  const opened = await opening;

  invariant(!isRefused(opened), 'Expected an open that is not refused.');

  return opened;
}
