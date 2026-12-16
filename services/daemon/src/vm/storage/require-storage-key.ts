import invariant from 'tiny-invariant';
import { isStorageKey } from './is-storage-key';

export function requireStorageKey(key: string): string {
  invariant(isStorageKey(key), `${JSON.stringify(key)} is not a storage key`);

  return key;
}
