import type { Check } from '@impz/daemon/host/core/ask';
import { isRefused } from '@impz/daemon/host/core/refused';
import type { ImpID } from '@impz/daemon/host/core/types';
import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';

type Opening = NonNullable<Parameters<Impd['openProgram']>[3]>;

type ExecRequest = Exclude<Opening['start'], { readonly kind: 'attach' | 'sftp' }>['request'];

type AttachRequest = Extract<Opening['start'], { readonly kind: 'attach' }>['request'];

interface ProgramOpens {
  readonly openProgram: (id: ImpID, by: Check, opening: Opening) => ReturnType<Impd['openProgram']>;
  readonly readImpID: (name: string) => Promise<string | undefined>;
}

interface ProgramCall {
  // the imp that an earlier read found, in place of the one that has the name now
  readonly id?: string;
  readonly by?: Check;
  readonly signal?: AbortSignal;
}

// The programs of an impd by the request a guest agent takes, for a test that calls no route. Each
// one throws its refusal.
export function buildProgramOpens(impd: ProgramOpens) {
  const requireImpID = async (name: string, known: string | undefined): Promise<ImpID> => {
    if (known !== undefined) {
      return toTagged<ImpID>(known);
    }

    const id = await impd.readImpID(name);

    if (id === undefined) {
      throw Object.assign(new Error(`imp ${name} not found`), { code: 'NOT_FOUND' });
    }

    return toTagged<ImpID>(id);
  };

  const open = async (
    name: string,
    call: ProgramCall,
    opening: Pick<Opening, 'start' | 'wakes'>,
    required: ExecRequest['require'],
  ) => {
    const id = await requireImpID(name, call.id);

    const opened = await impd.openProgram(id, call.by ?? (() => Promise.resolve(null)), {
      ...opening,
      needsSetUp: required?.includes('broker') === true,
      signal: call.signal ?? new AbortController().signal,
    });

    if (isRefused(opened)) {
      throw Object.assign(new Error(opened.message), { code: opened.code, data: opened.data });
    }

    return opened;
  };

  return {
    openExec: (name: string, request: ExecRequest, call: ProgramCall = {}) =>
      open(
        name,
        call,
        { start: { kind: pickStartKind(request), request }, wakes: true },
        request.require,
      ),
    openAttach: (name: string, request: AttachRequest, call: ProgramCall = {}) =>
      open(
        name,
        call,
        { start: { kind: 'attach', request }, wakes: request.wake ?? true },
        request.require,
      ),
  };
}

function pickStartKind(request: ExecRequest) {
  return match(request)
    .with({ outer: true }, () => 'agent' as const)
    .when(
      (plain) => plain.session === undefined,
      () => 'program' as const,
    )
    .otherwise(() => 'session' as const);
}
