import type { FilesID, Json, Trx } from '@impz/daemon/host/core/types';
import type { Left } from './part';

export interface HostPartValue {
  readonly value: Json;

  // the saved files that the value names, to bring along
  readonly files: readonly FilesID[];
}

// writes one disk of a backup to a path; "path" comes from the backup
export type FetchDisk = (path: string, to: string) => Promise<void>;

// what a host has besides imps, for a backup of the whole host
export interface HostPart {
  readonly name: string;

  // goes only into a backup that has the copy of the database
  readonly isSensitive: boolean;
  readonly read: (trx: Trx) => Promise<HostPartValue>;

  // What is here already wins. Answers what it could not bring.
  readonly restore: (value: Json, fetch: FetchDisk) => Promise<readonly Left[]>;
}
