import type { BackgroundWork } from '@zgeoff/std';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { AdmissionRequest } from '../../vm/imps-contract/memory-admission';
import type { RoomOutcome } from './types';

interface GovernorDecision {
  readonly decision: 'admitted' | 'refused' | 'slept';
  readonly impId: string;
  readonly name: string;
  readonly trigger: string;
  readonly usedMib: number;
  readonly reserveMib?: number;
  readonly neededMib?: number;
  readonly protectedCount?: number;
}

interface GovernorEventsDeps {
  readonly budgetMib: number;
  readonly now: () => number;
  readonly events?: Pick<ImpEventLog, 'write'> | undefined;
  readonly background: Pick<BackgroundWork, 'run'>;
}

export function createGovernorEvents(deps: GovernorEventsDeps) {
  const emitDecision = (decision: GovernorDecision): void => {
    deps.background.run('record a governor decision', () =>
      deps.events?.write(
        { ev: 'GovernorDecision', budgetMib: deps.budgetMib, ...decision },
        deps.now(),
      ),
    );
  };

  // an admission of a VM with no imp name, such as a template build, publishes nothing
  const emitAdmission = (
    request: AdmissionRequest,
    decision: 'admitted' | 'refused',
    usedMib: number,
    refusal?: Partial<Pick<GovernorDecision, 'neededMib' | 'protectedCount' | 'trigger'>>,
  ): void => {
    if (request.name !== null) {
      emitDecision({
        decision,
        impId: request.id,
        name: request.name,
        trigger: 'admission',
        usedMib,
        reserveMib: request.reserveMib,
        ...refusal,
      });
    }
  };

  return {
    emitDecision,
    emitAdmission,

    // the room can fit by the time the limit refuses the request, and then nothing more is needed
    emitTimeout: (
      request: AdmissionRequest,
      room: Pick<RoomOutcome, 'effectiveMib' | 'missingMib' | 'protected'>,
    ): void => {
      emitAdmission(request, 'refused', room.effectiveMib, {
        neededMib: Math.max(0, room.missingMib),
        protectedCount: room.protected.length,
      });
    },
  };
}
