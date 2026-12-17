// The addresses that busybox nslookup printed for the name it looked up, or null when no server
// answered. The resolver's own address comes before the first `Name:` line, so it is skipped.
export function parseNslookupAddresses(output: string): readonly string[] | null {
  if (output.includes('no servers could be reached')) {
    return null;
  }

  const answered = output
    .split(/^Name:/mv)
    .slice(1)
    .join('\n');

  return [...answered.matchAll(/^Address:\s*(?<address>\S+)$/gmv)].map(
    (found) => found.groups?.['address'] ?? '',
  );
}
