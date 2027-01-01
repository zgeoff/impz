import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { match } from 'ts-pattern';

type Opening = NonNullable<Parameters<Impd['openGuestProgram']>[0]>;

type ExecStart = Exclude<Opening['start'], { readonly kind: 'attach' | 'sftp' }>;

type AttachStart = Extract<Opening['start'], { readonly kind: 'attach' }>;

type OpenGuestProgram = (opening: Opening) => ReturnType<Impd['openGuestProgram']>;

// The programs of an impd by the request a guest agent takes, for a test that calls no route.
export function buildProgramOpens(openProgram: OpenGuestProgram) {
  return {
    openExec: (
      name: string,
      request: ExecStart['request'],
      feature?: ExecStart['feature'],
      target?: Opening['target'],
    ) =>
      openProgram({
        target: target ?? { kind: 'name', name },
        start: { kind: pickStartKind(request), request, feature },
        wakes: true,
        needsSetUp: request.require?.includes('broker') === true,
      }),
    openAttach: (name: string, request: AttachStart['request'], target?: Opening['target']) =>
      openProgram({
        target: target ?? { kind: 'name', name },
        start: { kind: 'attach', request },
        wakes: request.wake ?? true,
        needsSetUp: request.require?.includes('broker') === true,
      }),
  };
}

function pickStartKind(request: ExecStart['request']) {
  return match(request)
    .with({ outer: true }, () => 'agent' as const)
    .when(
      (plain) => plain.session === undefined,
      () => 'program' as const,
    )
    .otherwise(() => 'session' as const);
}
