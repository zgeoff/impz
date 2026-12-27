import type { Check } from '@impz/daemon/host/core/ask';
import type { CopyPath } from '@impz/daemon/host/core/field-rules';
import type { WritableImp } from '@impz/daemon/host/core/imp';
import { isRefused } from '@impz/daemon/host/core/refused';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { FilesID, ImpID, Json, Trx } from '@impz/daemon/host/core/types';

// what a copy did not bring along, for the caller to pass on
export interface Left {
  readonly what: string;
  readonly why: string;
}

export interface PartValue {
  readonly part: string;
  readonly value: Json;
}

export interface PartSource {
  readonly path: CopyPath | 'new';
  readonly by: Check | 'impd';
}

// drop: reported. refuse: stops the copy. Both only when the value isn't the initial one. silent:
// the core writes and reports nothing, such as when createImp's "also" brings the rows.
export type PartRule = 'carry' | 'drop' | 'refuse' | 'silent';

// what a feature keeps about an imp that goes with the imp
export interface Part<T extends Json> {
  // the name it is stored under
  readonly name: string;
  readonly initial: T;

  // also reads what an older host or backup wrote
  readonly parse: (value: Json) => T | Refused;

  // The saved files that a value names, oldest first. They travel with the copy. "write" holds them
  // for the new imp: they are on the host by then, under the same IDs.
  readonly files?: (value: T) => readonly FilesID[];
  readonly read: (trx: Trx, id: ImpID) => Promise<T>;

  // in the transaction that inserts the imp; returns what it could not bring
  readonly write: (
    trx: Trx,
    imp: WritableImp,
    value: T,
    from: PartSource,
  ) => Promise<readonly Left[] | Refused>;

  // Removes what the value no longer has, and adds nothing. Start-up refuses a feature with a
  // "right" table whose part lacks it.
  readonly narrow?: (trx: Trx, id: ImpID, to: T) => Promise<void>;
  readonly rules: Readonly<Record<CopyPath, PartRule>>;
}

// a part as the core sees it; only the feature that made it can build a value for it
export type StoredPart = Omit<Part<Json>, 'parse'>;

export interface DefinedPart<T extends Json> extends StoredPart {
  readonly toValue: (value: T) => PartValue;
}

export function definePart<T extends Json>(part: Part<T>): DefinedPart<T> {
  const listFiles = part.files;
  const narrow = part.narrow;

  return {
    name: part.name,
    initial: part.initial,
    read: part.read,
    rules: part.rules,
    write: (trx, imp, value, from) => {
      const parsed = part.parse(value);

      return isRefused(parsed) ? Promise.resolve(parsed) : part.write(trx, imp, parsed, from);
    },
    ...(listFiles !== undefined && {
      files: (value: Json) => {
        const parsed = part.parse(value);

        return isRefused(parsed) ? [] : listFiles(parsed);
      },
    }),
    ...(narrow !== undefined && {
      narrow: async (trx: Trx, id: ImpID, value: Json) => {
        const parsed = part.parse(value);

        // rights that can't be read are no rights
        const kept = isRefused(parsed) ? part.initial : parsed;

        await narrow(trx, id, kept);
      },
    }),
    toValue: (value) => ({ part: part.name, value }),
  };
}
