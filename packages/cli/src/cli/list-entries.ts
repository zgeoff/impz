type EntryRecord<T> = Readonly<Record<string, T>>;

type EntryTable<T> = EntryRecord<T> | ReadonlyMap<string, T> | readonly T[];

// impz keys its sub-commands in a record or a map; gunshi also takes an array, whose entries take
// their names from the commands, which lazy ones do not carry here, so refuse it
export function listEntries<T>(table: EntryTable<T>): [string, T][] {
  if (isArray(table)) {
    throw new TypeError('declare sub-commands in a record or a map, not an array');
  }

  return isMap(table) ? [...table] : Object.entries(table);
}

function isArray<T>(table: EntryTable<T>): table is readonly T[] {
  return Array.isArray(table);
}

function isMap<T>(table: EntryRecord<T> | ReadonlyMap<string, T>): table is ReadonlyMap<string, T> {
  return table instanceof Map;
}
