// A principal ID's `sub` as the principal string impd stored before principals had IDs, which a
// lease row and a move header still carry. It inverts the mapping of an old string to its `sub`.
export function toLegacyPrincipal(sub: string): string {
  if (sub === 'token:root') {
    return 'root';
  }

  if (sub.startsWith('ssh:')) {
    return `key:${sub.slice('ssh:'.length)}`;
  }

  if (sub.startsWith('tailnet-node:')) {
    return `tailnet:${sub.slice('tailnet-node:'.length)}`;
  }

  if (sub.startsWith('tailnet:')) {
    return `tailnet-user:${sub.slice('tailnet:'.length)}`;
  }

  return sub;
}
