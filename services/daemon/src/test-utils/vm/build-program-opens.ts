import { match } from 'ts-pattern';
import type { OpenGuestProgram } from '../../services/programs/types';
import type { ExecBackend } from '../../vm/guest-channels/types';

// The programs of an impd by the request a guest agent takes, for a test that calls no route.
export function buildProgramOpens(openProgram: OpenGuestProgram): ExecBackend {
  return {
    openExec: (name, request, feature, target) =>
      openProgram({
        target: target ?? { kind: 'name', name },
        start: { kind: pickStartKind(request), request, feature },
        wakes: true,
        needsSetUp: request.require?.includes('broker') === true,
      }),
    openAttach: (name, request, target) =>
      openProgram({
        target: target ?? { kind: 'name', name },
        start: { kind: 'attach', request },
        wakes: request.wake ?? true,
        needsSetUp: request.require?.includes('broker') === true,
      }),
  };
}

type ExecRequest = Parameters<ExecBackend['openExec']>[1];

function pickStartKind(request: ExecRequest) {
  return match(request)
    .with({ outer: true }, () => 'agent' as const)
    .when(
      (plain) => plain.session === undefined,
      () => 'program' as const,
    )
    .otherwise(() => 'session' as const);
}
