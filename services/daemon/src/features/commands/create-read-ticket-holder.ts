import { findTokenID } from '../../platform/caller/find-token-id';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { TicketHolder } from './exec-tickets';

interface TicketHolderDeps {
  readonly tokens: {
    readonly readByID: (
      id: string,
      issued: Readonly<Principal>,
    ) => Principal | null | Promise<Principal | null>;
  };
  readonly imps: { readonly readImpRecord: (ref: string) => Promise<ImpRecord | undefined> };
  readonly canExec: (caller: Readonly<Principal>, imp: ImpRecord, nowMs: number) => boolean;
  readonly now: () => number;
}

// A token's principal is read again from its token, so a grant that changed since the issue counts;
// it keeps the kind, expiry and revocation binding it was issued with. Any other principal is kept
// as issued. A ticket opens only an existing imp that the grants let it exec in.
export function createReadTicketHolder(
  deps: Readonly<TicketHolderDeps>,
): (holder: Readonly<TicketHolder>) => Promise<TicketHolder | null> {
  return async (holder) => {
    const current = await readCurrent(deps.tokens, holder.principal);

    if (current === null) {
      return null;
    }

    const record = await deps.imps.readImpRecord(holder.impId);

    if (record === undefined || record.claim?.isHidden === true) {
      return null;
    }

    const isAllowed = deps.canExec(current, record, deps.now());

    return isAllowed ? { impId: holder.impId, principal: current } : null;
  };
}

async function readCurrent(
  tokens: TicketHolderDeps['tokens'],
  issued: Readonly<Principal>,
): Promise<Principal | null> {
  const tokenId = findTokenID(issued);

  if (tokenId === null) {
    return issued;
  }

  const found = await tokens.readByID(tokenId, issued);

  return found === null
    ? null
    : {
        ...found,
        kind: issued.kind,
        expiresAt: issued.expiresAt,
        revokedBy: issued.revokedBy,
      };
}
