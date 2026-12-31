import { match } from 'ts-pattern';
import type * as z from 'zod';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { TrustedIssuer } from '../trust/types';
import { claimNonce } from './claim-nonce';
import { PEER_CALLS } from './constants';
import type { OfferReads } from './create-offer-reads';
import type { AdmitCall, Receiver } from './create-receiver';
import type { SendSteps } from './create-send-steps';
import type { MoveIndex, PeerAnswer, PeerAsk, PeerCallName, SignedCall, TicketDeps } from './types';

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

  // the files that this host offers to the caller under the ticket
  readonly readIndex: (ticket: string, call: SignedCall) => Promise<MoveIndex | Refused>;
  readonly openBlob: (
    ticket: string,
    call: SignedCall,
    wanted: Readonly<{ digest: string; fromByte: number }>,
  ) => Promise<AsyncIterable<Uint8Array> | Refused>;
}

interface Sides {
  readonly receiver: Pick<Receiver, 'checkMove' | 'openMove'>;
  readonly sender: Pick<SendSteps, 'acceptMove' | 'endMove' | 'dropMove'>;
  readonly reads: Pick<OfferReads, 'readIndex' | 'openBlob'>;
}

// Answers the calls of other hosts about tickets. Each answer runs `admit` inside the transaction of
// its write: it stores the call's nonce, and reads again whether this host trusts the key.
export function createTicketResponder(
  deps: Pick<TicketDeps, 'tables' | 'readTrusted'>,
  sides: Sides,
): TicketResponder {
  const answers: Answers = {
    check: sides.receiver.checkMove,
    open: sides.receiver.openMove,
    accept: sides.sender.acceptMove,
    done: sides.sender.endMove,
    drop: sides.sender.dropMove,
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

  const makeAdmit =
    (call: SignedCall): AdmitCall =>
    async (trx, atMs) => {
      const caller = await readCaller(call, trx);

      return isRefused(caller) ? caller : claimNonce(deps.tables, trx, atMs, call);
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

    return isRefused(peer) ? peer : answers[name](ask.data, peer, makeAdmit(call));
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
    readIndex: async (ticket, call) => {
      const peer = await readCaller(call);

      return isRefused(peer) ? peer : sides.reads.readIndex(ticket, peer, makeAdmit(call));
    },
    openBlob: async (ticket, call, wanted) => {
      const peer = await readCaller(call);

      return isRefused(peer) ? peer : sides.reads.openBlob(ticket, wanted, peer, makeAdmit(call));
    },
  };
}
