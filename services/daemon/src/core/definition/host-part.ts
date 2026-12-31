import type { FilesID, Json, Trx } from '../tables/types';
import type { Left } from './types';

export interface HostPartValue {
  readonly value: Json;

  // the saved files that the value names, to bring along
  readonly files: readonly FilesID[];
}

// Writes the files that a backup has under an ID into a folder. Throws when the backup has none.
export type FetchFiles = (id: FilesID, folder: string) => Promise<void>;

export interface HostPartReport {
  // the name of each thing that came back
  readonly restored: readonly string[];
  readonly left: readonly Left[];
}

export interface SavedHostPart {
  // What is here already wins.
  readonly restore: (fetch: FetchFiles) => Promise<HostPartReport>;
}

// what a host has besides imps, for a backup of the whole host
export interface HostPart<Saved extends SavedHostPart = SavedHostPart> {
  readonly name: string;

  // goes only into a backup that has the copy of the database
  readonly isSensitive: boolean;
  readonly read: (trx: Trx) => Promise<HostPartValue>;

  // null for a value that this impd can't read, so that a restore refuses it before any change
  readonly parse: (value: Json) => Saved | null;
}
