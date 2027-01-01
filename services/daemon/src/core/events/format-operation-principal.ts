import type { PrincipalId } from '@impz/api';

// a principal ID as an operation's row stores who started it
export function formatOperationPrincipal(id: Readonly<PrincipalId>): string {
  return JSON.stringify([id.iss, id.sub]);
}
