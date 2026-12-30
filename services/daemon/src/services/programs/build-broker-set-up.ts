import type { ImpRecord } from '../../platform/db/list-imps';
import type { BrokerExecEnv } from '../../vm/guest-channels/broker-exec-env';
import { buildBrokerEnv, buildBrokerNotReadyError } from './build-broker-env';

export function buildBrokerSetUp(
  readBroker: (imp: ImpRecord, signal: AbortSignal | undefined) => Promise<BrokerExecEnv>,
) {
  return {
    prepare: async (
      imp: ImpRecord,
      requested: readonly string[],
      required: boolean,
      signal: AbortSignal | undefined,
    ) => {
      const broker = await readBroker(imp, signal);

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
