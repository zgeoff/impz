import { match } from 'ts-pattern';
import type * as z from 'zod';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { TrustedIssuer } from '../trust/types';
import { claimNonce } from './claim-nonce';
import type { CallNonce } from './claim-nonce';
import { PEER_CALLS } from './constants';
import type { AdmitCall, Receiver } from './create-receiver';
import type { PeerAnswer, PeerAsk, PeerCallName, TicketDeps } from './types';

// A call whose signature a trusted key made, which nothing else has checked yet
export interface SignedCall extends CallNonce {
  // the public half of the key that signed it
  readonly keyX: string;
}

type Answers = {
  readonly [Name in PeerCallName]: (
    ask: PeerAsk<Name>,
    peer: TrustedIssuer,
    admit: AdmitCall,
  ) => Promise<PeerAnswer<Name> | Refused>;
};

export interface TicketResponder {
  // the answer to a call, or null for a call that this host doesn't have
  readonly respond: (
    name: string,
    call: SignedCall,
    body: unknown,
  ) => Promise<PeerAnswer<PeerCallName> | Refused | null>;
}

const NO_TICKET = buildRefused('NO_TICKET', 'this host has no such ticket');

// Answers the calls of other hosts about tickets. Each answer runs `admit` inside the transaction of
// its write: it stores the call's nonce, and reads again whether this host trusts the key.
export function createTicketResponder(
  deps: Pick<TicketDeps, 'tables' | 'transact' | 'readTrusted'>,
  receiver: Pick<Receiver, 'checkMove' | 'openMove'>,
): TicketResponder {
  const refuseUnknown = async (_ask: unknown, _peer: TrustedIssuer, admit: AdmitCall) => {
    const denied = await deps.transact(admit);

    return denied ?? NO_TICKET;
  };

  const answers: Answers = {
    check: receiver.checkMove,
    open: receiver.openMove,
    accept: refuseUnknown,
    done: refuseUnknown,
    drop: refuseUnknown,
  };

  const readCaller = async (
    call: SignedCall,
    trx?: Parameters<AdmitCall>[0],
  ): Promise<TrustedIssuer | Refused> => {
    const peer = await deps.readTrusted(call.issuer, trx);

    return peer?.keys.some((key) => key.x === call.keyX) === true
      ? peer
      : buildRefused('UNAUTHORIZED', 'this host no longer trusts the host that called');
  };

  const answer = async <Name extends PeerCallName>(
    name: Name,
    schema: z.ZodType<PeerAsk<Name>>,
    call: SignedCall,
    body: unknown,
  ): Promise<PeerAnswer<Name> | Refused> => {
    const ask = schema.safeParse(body);

    if (!ask.success) {
      return buildRefused('BAD_REQUEST', `this host can't read the call ${name}`);
    }

    const peer = await readCaller(call);

    if (isRefused(peer)) {
      return peer;
    }

    return answers[name](ask.data, peer, async (trx, atMs) => {
      const caller = await readCaller(call, trx);

      return isRefused(caller) ? caller : claimNonce(deps.tables, trx, atMs, call);
    });
  };

  return {
    respond: (name, call, body) =>
      match(name)
        .returnType<Promise<PeerAnswer<PeerCallName> | Refused | null>>()
        .with('check', (each) => answer(each, PEER_CALLS.check.ask, call, body))
        .with('open', (each) => answer(each, PEER_CALLS.open.ask, call, body))
        .with('accept', (each) => answer(each, PEER_CALLS.accept.ask, call, body))
        .with('done', (each) => answer(each, PEER_CALLS.done.ask, call, body))
        .with('drop', (each) => answer(each, PEER_CALLS.drop.ask, call, body))
        .otherwise(() => Promise.resolve(null)),
  };
}
