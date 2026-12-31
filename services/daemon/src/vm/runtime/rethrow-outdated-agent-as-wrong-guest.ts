import { WrongGuestError } from '../../core/drivers/vm/wrong-guest-error';
import { isAgentError } from '../agent-client/is-agent-error';

// An agent that answers `reidentify` with an unknown op is one that cannot take a new identity,
// which makes the memory another guest's.
export function rethrowOutdatedAgentAsWrongGuest(error: unknown): never {
  const cause = error instanceof Error ? error.cause : undefined;

  if (isAgentError(cause, 'AGENT_OUTDATED')) {
    throw new WrongGuestError(cause.message, { cause });
  }

  throw error;
}
