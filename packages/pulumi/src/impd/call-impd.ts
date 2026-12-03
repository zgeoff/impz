import { ORPCError } from '@impz/client';
import { ImpdCallError } from './impd-call-error';

// Runs one call to impd. A refusal fails with impd's code and message, and a call that never
// reached impd fails with the transport's message, and nothing else of the request: the request
// holds the token or a secret's value. The provider never retries.
export async function callImpd<Result>(
  procedure: string,
  call: () => Promise<Result>,
): Promise<Result> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ORPCError) {
      throw new ImpdCallError(procedure, error.code, error.message);
    }

    const reason = error instanceof Error ? error.message : 'the call failed';

    throw new ImpdCallError(procedure, 'UNREACHABLE', reason);
  }
}
