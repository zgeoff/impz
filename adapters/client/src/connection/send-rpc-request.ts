import { PROCEDURE_LIMITS } from '@impz/api';
import { requireNoRedirect } from './require-no-redirect';
import { sendLongCall } from './send-long-call';
import type { StartTimer } from './send-long-call';

interface Transport {
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly startTimer?: StartTimer;
}

export async function sendRpcRequest(
  transport: Readonly<Transport>,
  request: Request,
  procedure: string,
): Promise<Response> {
  const deadlineMs = PROCEDURE_LIMITS.get(procedure)?.deadlineMs;

  const response = await (deadlineMs === undefined || deadlineMs === null
    ? (transport.fetch ?? fetch)(request)
    : sendLongCall(request, {
        procedure,
        deadlineMs,
        ...(transport.startTimer !== undefined && { startTimer: transport.startTimer }),
        send: transport.fetch ?? null,
      }));

  await requireNoRedirect(response);

  return response;
}
