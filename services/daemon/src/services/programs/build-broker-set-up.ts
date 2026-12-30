import type { ImpRecord } from '../../platform/db/list-imps';
import { withConnectFailure } from '../../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../../vm/guest-channels/broker-exec-env';
import type { ProgramRuntime } from '../../vm/guest-channels/types';
import { buildBrokerEnv, buildBrokerNotReadyError } from './build-broker-env';

export function buildBrokerSetUp(
  runtime: Pick<ProgramRuntime, 'dial'>,
  readExecEnv: ReadBrokerExecEnv,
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

      const env = buildBrokerEnv(broker, requested, required);

      return env instanceof Error ? env : { vmId: imp.vmId, env };
    },
    refuseTimeout: (durationMs: number) =>
      buildBrokerNotReadyError(
        `the broker CA setup did not finish within ${String(durationMs)} ms`,
      ),
    refuseEarlierBoot: () =>
      buildBrokerNotReadyError('the imp booted again after the broker CA step'),
  };
}
