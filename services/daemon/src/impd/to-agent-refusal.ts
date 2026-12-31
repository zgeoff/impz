import { ImpdError } from '../platform/errors/impd-error';
import { AgentError } from '../vm/agent-client/agent-connection';

// The guest agent refuses with an error of its own. Any other error stays as it is.
export function toAgentRefusal(error: unknown): unknown {
  return error instanceof AgentError
    ? new ImpdError(error.code, { message: error.detail, data: error.data })
    : error;
}
