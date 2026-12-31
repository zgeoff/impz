// IPv4 first, then IPv6
export function splitFamilies(entries: readonly string[]): readonly [string[], string[]] {
  return [
    entries.filter((entry) => !entry.includes(':')),
    entries.filter((entry) => entry.includes(':')),
  ];
}
