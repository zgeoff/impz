import { createAuditProcedures } from './create-audit-procedures';
import type { AuditProceduresDeps } from './create-audit-procedures';
import { createIdentityProcedures } from './create-identity-procedures';
import type { IdentityProceduresDeps } from './create-identity-procedures';

interface CredentialBrokerPartDeps extends AuditProceduresDeps, IdentityProceduresDeps {}

export function createCredentialBrokerPart(deps: CredentialBrokerPartDeps) {
  const identity = deps.identity;
  const info = identity === null ? undefined : { issuer: identity.issuer };

  return {
    name: 'credential-broker',
    procedures: {
      audit: createAuditProcedures(deps),
      identity: createIdentityProcedures(deps),
    },
    flags: { secretIdentity: identity !== null },
    hostSection: 'identity',
    readHostInfo: () => Promise.resolve(info),
  } as const;
}
