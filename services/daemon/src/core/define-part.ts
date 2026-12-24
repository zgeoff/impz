import { isRefused } from './is-refused';
import type { Json, Part, StoredPart } from './types';

export function definePart<T extends Json>(part: Part<T>): StoredPart {
  const listFiles = part.files;

  return {
    name: part.name,
    initial: part.initial,
    read: part.read,
    rules: part.rules,
    files: (value) => {
      const parsed = part.parse(value);

      return listFiles === undefined || isRefused(parsed) ? [] : listFiles(parsed);
    },
    write: (trx, imp, value) => {
      const parsed = part.parse(value);

      return isRefused(parsed) ? Promise.resolve(parsed) : part.write(trx, imp, parsed);
    },
  };
}
