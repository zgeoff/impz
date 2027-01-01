import { formatImpRef } from '@impz/api';
import type { ImpRecord } from '../rows/list-imps';
import type { CallAsk } from './ask';

// What an error calls the imp. One that is gone has no name left to read.
export function formatAskedImp(
  ask: Readonly<Pick<CallAsk, 'id' | 'reference'>>,
  imp: Readonly<Pick<ImpRecord, 'name' | 'project'>> | undefined,
): string {
  return ask.reference ?? (imp === undefined ? ask.id : formatImpRef(imp));
}
