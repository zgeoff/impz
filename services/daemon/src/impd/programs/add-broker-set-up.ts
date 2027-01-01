import type { AgentDial } from '../../core/drivers/vm/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { StartTimer } from '../../platform/process/start-timer';
import type { ReadBrokerExecEnv } from '../../services/programs/broker-exec-env';
import { buildBrokerSetUp } from '../../services/programs/build-broker-set-up';
import { withConnectFailure } from '../../vm/agent-client/with-connect-failure';
import type { Programs } from './types';

interface BrokerSetUpParts {
  readonly readExecEnv: ReadBrokerExecEnv;
  readonly startTimer: StartTimer;
}

// Gives each program the variables of the broker. The broker starts after the programs are made.
export function addBrokerSetUp(
  programs: Pick<Programs, 'addSetUp'>,
  dial: (imp: ImpRecord) => AgentDial,
  parts: BrokerSetUpParts,
): void {
  const setUp = buildBrokerSetUp((imp, signal) =>
    withConnectFailure({ imp: imp.name, op: 'exec' }, () =>
      parts.readExecEnv(imp, dial(imp), signal),
    ),
  );

  programs.addSetUp({ ...setUp, startTimer: parts.startTimer });
}
