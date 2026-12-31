import type { ImpDatabase } from '../../platform/db/open-database';
import type { StartTimer } from '../../platform/process/start-timer';
import { isBrokerRequired } from '../../services/programs/build-broker-env';
import { buildBrokerSetUp } from '../../services/programs/build-broker-set-up';
import { withConnectFailure } from '../../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../../vm/guest-channels/broker-exec-env';
import type { CreateProgramBackend } from '../../vm/guest-channels/types';
import { pickLegacyStartKind } from './pick-legacy-start-kind';
import type { ProgramParts } from './types';
import { wireProgramOpener } from './wire-program-opener';

export function wireProgramBackend(
  db: ImpDatabase,
  parts: ProgramParts,
  readExecEnv: ReadBrokerExecEnv,
  startTimer: StartTimer,
): CreateProgramBackend {
  return (runtime) => {
    const setUp = buildBrokerSetUp((imp, signal) =>
      withConnectFailure({ imp: imp.name, op: 'exec' }, () =>
        readExecEnv(imp, runtime.dial(imp), signal),
      ),
    );

    parts.programs.addSetUp({ ...setUp, startTimer });

    const openProgram = wireProgramOpener(db, parts, runtime);

    return {
      openExec: (name, request, feature, target) =>
        openProgram({
          target: target ?? { kind: 'name', name },
          start: {
            kind: pickLegacyStartKind(request),
            request,
            feature,
          },
          wakes: true,
          needsSetUp: isBrokerRequired(request.require),
        }),
      openAttach: (name, request, target) =>
        openProgram({
          target: target ?? { kind: 'name', name },
          start: { kind: 'attach', request },
          wakes: request.wake ?? true,
          needsSetUp: isBrokerRequired(request.require),
        }),
    };
  };
}
