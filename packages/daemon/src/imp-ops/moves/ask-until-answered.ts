import { getErrorMessage } from '@impz/shared';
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
}

// Calls the sender until it names the outcome of the move. An unanswered call is followed by an
// `ask`, and an `ask` that finds no outcome by another `accept`, or `abort` for a wait that began
// with one. Only a signed "no such ticket" after the ticket's expiry ends it without an answer.
export async function askUntilAnswered(
  deps: Readonly<AskDeps>,
  first: 'accept' | 'ask' | 'abort',
): Promise<MovedOutcome> {
  const logger = getImpdLogger('move').with({ imp: deps.imp });
  let next = first;

  for (let attempt = 0; ; attempt += 1) {
    const result = await callOrNull(deps, next, logger);

    if (result?.kind === 'answered' && result.outcome !== null) {
      return result.outcome;
    }

    if (result?.kind === 'refused' && result.isNoSuchTicket && deps.isLapsed()) {
      return 'aborted';
    }

    if (result?.kind === 'refused') {
      logger.warning('the sender refused the {call} with {status}', {
        call: next,
        status: result.status,
      });
    }

    if (first === 'abort') {
      next = next === 'ask' && result?.kind === 'answered' ? 'abort' : 'ask';
    } else {
      next = next === 'ask' && result?.kind === 'answered' ? 'accept' : 'ask';
    }

    await deps.wait(pickAskDelay(attempt));
  }
}

async function callOrNull(
  deps: Readonly<AskDeps>,
  call: 'accept' | 'ask' | 'abort',
  logger: Readonly<{
    warning: (message: string, values: Record<string, unknown>) => void;
  }>,
): Promise<SendPeerResult | null> {
  try {
    return await deps.call(call);
  } catch (error) {
    logger.warning('the {call} to the sender failed: {error}', {
      call,
      error: getErrorMessage(error),
    });

    return null;
  }
}
