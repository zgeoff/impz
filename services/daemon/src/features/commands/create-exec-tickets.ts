import type { Caller } from '../../api/types';
import type { ImpID } from '../../core/tables/types';
import type { TicketSecrets } from './types';

const TICKET_TTL_MS = 30_000;
const MAX_LIVE_TICKETS_PER_CALLER = 32;
const MAX_LIVE_TICKETS = 1024;

interface IssuedTicket {
  readonly ticket: string;
  readonly expiresAt: Date;
}

interface TicketHolder {
  // the imp's ID, so every reference to the imp redeems the ticket
  readonly impID: ImpID;
  readonly caller: Caller;
}

interface LiveTicket extends TicketHolder {
  readonly hash: Uint8Array;
  readonly owner: string;
  readonly endsAtMs: number;
}

interface ExecTicketDeps {
  readonly nowMs: () => number;
  readonly secrets: TicketSecrets;
  readonly maxLiveTickets?: number;
}

export interface ExecTickets {
  readonly issue: (impID: ImpID, caller: Caller) => IssuedTicket;
  readonly redeem: (ticket: string) => TicketHolder | null;
}

// A browser WebSocket cannot send the bearer header, and a token must never
// land in a URL, so `/exec` takes a single-use ticket.
export function createExecTickets(deps: ExecTicketDeps): ExecTickets {
  const maxLiveTickets = deps.maxLiveTickets ?? MAX_LIVE_TICKETS;

  // in the order of their issue, so the first is the oldest
  const live = new Map<string, LiveTicket>();

  const removeEnded = () => {
    const nowMs = deps.nowMs();

    for (const [id, ticket] of live) {
      if (ticket.endsAtMs <= nowMs || ticket.caller.ended.aborted) {
        live.delete(id);
      }
    }
  };

  const removeOldest = (ids: readonly string[], max: number) => {
    const [oldest] = ids;

    if (oldest !== undefined && ids.length >= max) {
      live.delete(oldest);
    }
  };

  return {
    issue: (impID, caller) => {
      removeEnded();

      const owner = formatOwner(caller.principal);
      const owned = [...live].flatMap(([id, ticket]) => (ticket.owner === owner ? [id] : []));

      removeOldest(owned, MAX_LIVE_TICKETS_PER_CALLER);
      removeOldest([...live.keys()], maxLiveTickets);

      const minted = deps.secrets.mint();
      const callerEndsAtMs = caller.principal.expiresAt ?? Infinity;
      const endsAtMs = Math.min(deps.nowMs() + TICKET_TTL_MS, callerEndsAtMs);

      live.set(minted.id, { hash: minted.hash, impID, caller, owner, endsAtMs });

      return { ticket: minted.text, expiresAt: new Date(endsAtMs) };
    },
    redeem: (ticket) => {
      removeEnded();

      const parsed = deps.secrets.parse(ticket);
      const entry = parsed === null ? undefined : live.get(parsed.id);

      if (parsed === null || entry === undefined || !deps.secrets.isSame(parsed.hash, entry.hash)) {
        return null;
      }

      live.delete(parsed.id);

      return { impID: entry.impID, caller: entry.caller };
    },
  };
}

// Every ticket of one token counts against one quota, including those of an OAuth grant that the
// token approved: the grant's revokedBy names the token beside the grant.
function formatOwner(principal: Caller['principal']): string {
  const approver = principal.revokedBy.find((id) => id !== principal.credentialId);

  if (principal.kind === 'oauth' && approver !== undefined) {
    return `token:${approver}`;
  }

  return principal.kind === 'token' || principal.kind === 'dashboard'
    ? `token:${principal.credentialId}`
    : `${principal.kind}:${principal.display}`;
}
