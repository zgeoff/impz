import { readTrustedIssuer } from '../../platform/db/list-trusted-issuers';
import type { ImpDatabase } from '../../platform/db/open-database';
import { removeImpGrants } from '../../platform/db/remove-imp-grants';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

type UnkeptSetGrants =
  | { readonly kind: 'kept' }
  | { readonly kind: 'removed'; readonly reason: string; readonly secrets: readonly string[] };

// A set keeps its imp's grants only while this host trusts the sender with `--grants`. Otherwise
// this removes every grant the received imp holds and logs each one it removed, so a rerun that
// finds none logs nothing.
export async function removeUnkeptSetGrants(
  db: ImpDatabase,
  imp: Readonly<{ id: string; name: string }>,
  peerIssuer: string | null,
): Promise<UnkeptSetGrants> {
  const sender = peerIssuer === null ? null : await readTrustedIssuer(db, peerIssuer);

  if (sender?.isGrantsKept === true) {
    return { kind: 'kept' };
  }

  const reason =
    sender === null
      ? 'the sender is not a trusted host here; trust it with impz hosts trust <name> --key <file> --grants, or grant again'
      : `host ${sender.name} is trusted without --grants; run impz hosts trust ${sender.name} --key <file> --grants on this host, repeating its --url if it has one, or grant again`;

  const secrets = await removeImpGrants(db, imp.id);

  for (const secret of secrets) {
    logNotKept(imp.name, secret, reason);
  }

  return { kind: 'removed', reason, secrets };
}

export function logNotKept(impName: string, secretName: string, reason: string): void {
  getImpdLogger('move')
    .with({ imp: impName })
    .warning('grant {secretName} not kept: {reason}', { secretName, reason });
}
