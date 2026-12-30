import type {
  AgentDial,
  GuestRecord,
  ImpTarget,
  ServiceCalls,
  ServiceRuntime,
  StartTimer,
} from './types';

export interface WaitContext {
  readonly runtime: Pick<ServiceRuntime, 'readAgent'>;
  readonly guest: ServiceCalls;
  readonly now: () => number;
  readonly startTimer: StartTimer;
}

const LIST_RETRY_MS = 500;

export const SERVICE_LIST_WAIT_MS = 10_000;

export async function readRunningAgent(
  context: Readonly<WaitContext>,
  target: ImpTarget,
): Promise<{ readonly imp: GuestRecord; readonly dial: AgentDial | null }> {
  const runtime = context.runtime;
  const deadline = context.now() + SERVICE_LIST_WAIT_MS;

  for (;;) {
    target.signal?.throwIfAborted();

    const found = await runtime.readAgent(target);

    if (found.dial !== null || found.imp.state === 'sleeping') {
      return found;
    }

    if (found.imp.state !== 'running' || context.now() > deadline) {
      throw context.guest.buildFailure(
        'INVALID_STATE',
        `cannot list the services of an imp that is ${found.imp.state} (allowed: running, sleeping)`,
        { state: found.imp.state, allowed: ['running', 'sleeping'] },
      );
    }

    const waited = Promise.withResolvers<undefined>();

    context.startTimer(() => {
      waited.resolve(undefined);
    }, LIST_RETRY_MS);

    await waited.promise;
  }
}
