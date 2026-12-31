import { createAuditProcedures } from './create-audit-procedures';
import type { AuditProceduresDeps } from './create-audit-procedures';
import { createIdentityProcedures } from './create-identity-procedures';
import type { IdentityKeys } from './create-identity-procedures';

interface CredentialBrokerPartDeps extends AuditProceduresDeps {
  // null while impd has no issuer
  readonly identity: IdentityKeys | null;
}

export function createCredentialBrokerPart(deps: CredentialBrokerPartDeps) {
  const identity = deps.identity;
  const info = identity === null ? undefined : { issuer: identity.issuer };

  return {
    name: 'credential-broker',
    procedures: {
      audit: createAuditProcedures(deps),
      identity: createIdentityProcedures(identity),
    },
    flags: { secretIdentity: identity !== null },
    hostSection: 'identity',
    readHostInfo: () => Promise.resolve(info),
  } as const;
}
