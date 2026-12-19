import { getErrorMessage } from '@impz/shared';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SendPeerResult } from './call-send-peer';
import { pickAskDelay } from './pick-ask-delay';

export type MovedOutcome = 'moved' | 'aborted';

interface AskDeps {
  // null when the sender cannot be dialed now, such as a host that is no longer trusted
  readonly call: (call: 'accept' | 'ask' | 'abort') => Promise<SendPeerResult | null>;
  readonly wait: (durationMs: number) => Promise<void>;

  // true once the sender's ticket has certainly expired, which only a ticket that this host never
  // committed can outlive
  readonly isLapsed: () => boolean;
  readonly imp: string;

  // true while no call may have reached the sender, so the receiver may still give the move up
  readonly isUndoable: () => boolean;

  // the run's signal: a call that fails once a cancel or impd's stop aborted it ends the ask
  readonly signal: AbortSignal;
}

// Calls the sender until it names the outcome. Only a signed "no such ticket" after the ticket's
// expiry ends it without one, and a sender that cannot be dialed ends it with an error while
// the receiver may still give the move up.
export async function askUntilAnswered(
  deps: Readonly<AskDeps>,
  first: 'accept' | 'ask' | 'abort',
): Promise<MovedOutcome> {
  const logger = getImpdLogger('move').with({ imp: deps.imp });
  const action = first === 'ask' ? 'accept' : first;
  let next = first;

  for (let attempt = 0; ; attempt += 1) {
    const result = await callOrLost(deps, next, logger);

    if (result === null && deps.isUndoable()) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `the sender of ${deps.imp} is not trusted here any more, so no ${next} was made`,
      });
    }

    const reply = result === null || result === 'lost' ? undefined : result;

    if (reply?.kind === 'answered' && reply.outcome !== null) {
      return reply.outcome;
    }

    if (reply?.kind === 'refused' && reply.isNoSuchTicket && deps.isLapsed()) {
      return 'aborted';
    }

    if (reply?.kind === 'refused') {
      logger.warning('the sender refused the {call} with {status}', {
        call: next,
        status: reply.status,
      });
    }

    // a signed reply to an `ask` sends the move's own call again, and a lost one asks again
    const isRefusedUnknown = reply?.kind === 'refused' && reply.isNoSuchTicket;

    next = next === 'ask' && reply !== undefined && !isRefusedUnknown ? action : 'ask';

    await deps.wait(pickAskDelay(attempt));
  }
}

async function callOrLost(
  deps: Readonly<AskDeps>,
  call: 'accept' | 'ask' | 'abort',
  logger: Readonly<{
    warning: (message: string, values: Record<string, unknown>) => void;
  }>,
): Promise<SendPeerResult | null | 'lost'> {
  try {
    return await deps.call(call);
  } catch (error) {
    if (deps.signal.aborted) {
      throw error;
    }

    logger.warning('the {call} to the sender failed: {error}', {
      call,
      error: getErrorMessage(error),
    });

    return 'lost';
  }
}
