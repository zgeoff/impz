import type { TokenStore } from '../../identity/auth/token-store';
import type { ImpService } from '../../imps/imps/imp-service';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import { toPrincipal } from '../../platform/principal/to-principal';
import type { TicketHolder } from './exec-tickets';

interface TicketHolderDeps {
  readonly tokens: Pick<TokenStore, 'findById'>;
  readonly imps: Pick<ImpService, 'readImpRecord'>;
  readonly hostId: string;
  readonly now: () => number;
}

// A token's caller is read again from its token, so a grant that changed since the issue counts. An
// OAuth caller keeps its own scope, imps and revocation binding: its token is only its approver.
// A ticket opens only an existing imp that the current grants let the caller exec in.
export function createReadTicketHolder(
  deps: Readonly<TicketHolderDeps>,
): (holder: Readonly<TicketHolder>) => Promise<TicketHolder | null> {
  return async (holder) => {
    const caller =
      holder.caller.tokenId === null || holder.caller.grantId !== null
        ? holder.caller
        : deps.tokens.findById(holder.caller.tokenId);

    if (caller === null) {
      return null;
    }

    const record = await deps.imps.readImpRecord(holder.name);

    if (record === undefined) {
      return null;
    }

    const isAllowed = isImpVisible(
      toPrincipal(caller, deps.hostId),
      toImpAttributes(record),
      'exec',
      deps.now(),
    );

    return isAllowed ? { name: holder.name, caller } : null;
  };
}
