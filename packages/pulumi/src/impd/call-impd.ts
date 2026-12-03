import { ORPCError } from '@impz/client';
import { ImpdCallError } from './impd-call-error';

// Runs one call to impd. A failure carries the procedure and a code, and nothing of the text that
// impd or the transport wrote: that text can echo the request, which holds the token or a secret's
// value, and Pulumi prints a provider's error. The provider never retries.
export async function callImpd<Result>(
  procedure: string,
  call: () => Promise<Result>,
): Promise<Result> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ORPCError) {
      throw new ImpdCallError(procedure, error.code);
    }

    throw new ImpdCallError(procedure, 'UNREACHABLE');
  }
}
