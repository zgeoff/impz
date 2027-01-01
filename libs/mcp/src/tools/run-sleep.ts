import { CALL_WAIT_SECONDS } from './constants';
import type { ToolContext } from './define-tool';
import { waitInTime } from './wait-in-time';

type SleepContext = Readonly<Pick<ToolContext, 'client' | 'after' | 'waitSignal'>>;

// Puts an imp to sleep and says how it went, or that it is still pending once the wait is over:
// after 50 s, a cancel, or when the server stops.
export async function runSleep(context: SleepContext, reference: string): Promise<string> {
  const answer = context.client.imps.sleep({ name: reference, waitSeconds: CALL_WAIT_SECONDS });

  const imp = await waitInTime(context, answer, (impID, signal) =>
    context.client.imps.get({ name: impID }, { signal }),
  );

  return imp === null
    ? `pending: impd is still saving ${reference}. Call imp_inspect to see its state.`
    : `${reference} is ${imp.state}.`;
}
