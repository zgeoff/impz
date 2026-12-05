import type { TokenStore } from '../../identity/auth/token-store';
import type { ImpService } from '../../imps/imps/imp-service';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import type { Authenticated } from '../../platform/principal/authenticated';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import type { TicketHolder } from './exec-tickets';

interface TicketHolderDeps {
  readonly tokens: Pick<TokenStore, 'findAuthenticatedById'>;
  readonly imps: Pick<ImpService, 'readImpRecord'>;
  readonly now: () => number;
}

// A token's caller is read again from its token, so a grant that changed since the issue counts; it
// keeps the kind, expiry and revocation binding it was issued with. An OAuth caller keeps its own
// scope, imps and revocation binding. A ticket opens only an existing imp that the grants let it exec in.
export function createReadTicketHolder(
  deps: Readonly<TicketHolderDeps>,
): (holder: Readonly<TicketHolder>) => Promise<TicketHolder | null> {
  return async (holder) => {
    const current = readCurrent(deps.tokens, holder);

    if (current === null) {
      return null;
    }

    const record = await deps.imps.readImpRecord(holder.name);

    if (record === undefined) {
      return null;
    }

    const isAllowed = isImpVisible(current.principal, toImpAttributes(record), 'exec', deps.now());

    return isAllowed
      ? { name: holder.name, caller: current.caller, principal: current.principal }
      : null;
  };
}

function readCurrent(
  tokens: TicketHolderDeps['tokens'],
  holder: Readonly<TicketHolder>,
): Authenticated | null {
  if (holder.caller.tokenId === null || holder.caller.grantId !== null) {
    return holder;
  }

  const found = tokens.findAuthenticatedById(holder.caller.tokenId);

  return found === null ? null : buildRefreshedAuthenticated(holder, found);
}

function buildRefreshedAuthenticated(
  issued: Readonly<TicketHolder>,
  current: Readonly<Authenticated>,
): Authenticated {
  return {
    caller: { ...current.caller, kind: issued.caller.kind, expiresAt: issued.caller.expiresAt },
    principal: {
      ...current.principal,
      kind: issued.principal.kind,
      expiresAt: issued.principal.expiresAt,
      revokedBy: issued.principal.revokedBy,
    },
  };
}
