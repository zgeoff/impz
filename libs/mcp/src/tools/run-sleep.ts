import { CALL_WAIT_SECONDS } from './constants';
import type { ToolContext } from './define-tool';
import { formatPending } from './format-pending';
import { waitInTime } from './wait-in-time';

type SleepContext = Readonly<Pick<ToolContext, 'client' | 'after' | 'waitSignal'>>;

// Puts an imp to sleep and says how it went, or that it is still pending once the wait is over:
// after 50 s, a cancel, or when the server stops.
export async function runSleep(context: SleepContext, reference: string): Promise<string> {
  const answer = context.client.imps.sleep({ name: reference, waitSeconds: CALL_WAIT_SECONDS });

  const slept = await waitInTime(context, answer, (impID, signal) =>
    context.client.imps.get({ name: impID }, { signal }),
  );

  return slept.kind === 'pending'
    ? formatPending({
        operationID: slept.operationID,
        doing: `saving ${reference}`,
        check: 'Call imp_inspect to see its state.',
      })
    : `${reference} is ${slept.result.state}.`;
}
