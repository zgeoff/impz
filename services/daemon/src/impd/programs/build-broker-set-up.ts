import type { ImpRecord } from '../../platform/db/list-imps';
import type { StartTimer } from '../../platform/process/start-timer';
import { withConnectFailure } from '../../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../../vm/guest-channels/broker-exec-env';
import type { ProgramRuntime } from '../../vm/guest-channels/types';
import { buildBrokerNotReadyError, checkBrokerReady } from './check-broker-ready';
import { mergeEnv } from './merge-env';

export function buildBrokerSetUp(
  runtime: Pick<ProgramRuntime, 'dial'>,
  readExecEnv: ReadBrokerExecEnv,
  startTimer: StartTimer,
) {
  return {
    prepare: async (
      imp: ImpRecord,
      requested: readonly string[],
      required: boolean,
      signal: AbortSignal | undefined,
    ) => {
      const broker = await withConnectFailure({ imp: imp.name, op: 'exec' }, () =>
        readExecEnv(imp, runtime.dial(imp), signal),
      );

      const base = broker.kind === 'ready' ? broker.env : [];
      const env = mergeEnv(base, requested);
      const refusal = required ? checkBrokerReady(broker, env) : null;

      if (refusal !== null) {
        return refusal;
      }

      return { vmId: imp.vmId, env };
    },
    startTimer,
    refuseTimeout: (durationMs: number) =>
      buildBrokerNotReadyError(
        `the broker CA setup did not finish within ${String(durationMs)} ms`,
      ),
    refuseEarlierBoot: () =>
      buildBrokerNotReadyError('the imp booted again after the broker CA step'),
  };
}
