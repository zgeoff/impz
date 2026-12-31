import * as z from 'zod';
import { sendToPeer } from '../../features/moves/peers/send-to-peer';
import type { PeerDeps } from '../../features/moves/peers/send-to-peer';
import { NO_SUCH_TICKET_REASON } from './no-such-ticket-reason';
import { readJsonBody } from './read-json-body';

export type SendPeerCall = 'accept' | 'abort' | 'ask' | 'done';

const AnswerSchema = z.object({
  outcome: z.enum(['moved', 'aborted']).nullable(),
  phase: z.enum(['open', 'fetched', 'accepted', 'committed']),
});

const RefusalSchema = z.object({
  data: z.object({ reason: z.string() }).optional(),
});

export type SendPeerResult =
  | {
      readonly kind: 'answered';
      readonly outcome: 'moved' | 'aborted' | null;
      readonly phase: z.infer<typeof AnswerSchema>['phase'];
    }

  // a signed refusal: the status, and whether the sender holds no ticket with this ID
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly isNoSuchTicket: boolean;
    };

// Calls one of the sender's signed routes for a move that it holds, and returns the answer only
// when the expected issuer signed it. An answer with no valid signature, and a call that never
// reached the sender, throw, so a caller can tell a lost answer from a refusal.
export async function callSendPeer(
  deps: PeerDeps,
  target: Readonly<{ url: string; issuer: string }>,
  call: SendPeerCall,
  ticket: string,
): Promise<SendPeerResult> {
  const response = await sendToPeer(deps, {
    peer: target.url,
    path: `/move/send/${call}`,
    ticket,
    issuer: target.issuer,
  });

  const body = await readJsonBody(response);

  if (response.ok) {
    const answer = AnswerSchema.parse(body);

    return { kind: 'answered', outcome: answer.outcome, phase: answer.phase };
  }

  const refusal = RefusalSchema.safeParse(body);

  return {
    kind: 'refused',
    status: response.status,
    isNoSuchTicket:
      response.status === 401 &&
      refusal.success &&
      refusal.data.data?.reason === NO_SUCH_TICKET_REASON,
  };
}
