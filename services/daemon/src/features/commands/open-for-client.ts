import { parseImpRef } from '@impz/api';
import { match } from 'ts-pattern';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Check } from '../../core/write-imp/ask';
import type { ProgramStart, ProgramStream } from '../../services/programs/types';
import { buildMissingImp, nameMissingImp } from './name-missing-imp';
import type { ClientOpening, ExecGrant, NamedImp, ProgramAccess } from './types';

// Opens a program for one client. The name becomes an ID once, so a name that moves to another imp
// in between reaches neither, and each open leaves one audit row.
export async function openForClient(
  deps: ProgramAccess,
  grant: ExecGrant,
  opening: ClientOpening,
): Promise<ProgramStream | Refused> {
  const caller = grant.caller;
  const start = opening.start;
  const reference = opening.name;
  const startedAtMs = deps.nowMs();
  const procedure = pickAuditName(start);
  let imp: NamedImp | null = null;

  const record = (refusedWith: string | null) => {
    deps.access.recordCall({ procedure, caller, reference, imp, startedAtMs, refusedWith });
  };

  try {
    const ref = parseImpRef(reference);

    imp = ref === null ? null : await deps.readImp(ref);

    const answer =
      imp === null ? buildMissingImp(reference) : await openNamed(deps, grant, opening, imp.id);

    if (isRefused(answer)) {
      record(answer.code);

      return nameMissingImp(answer, reference);
    }

    record(null);

    if (start.kind === 'agent') {
      deps.recordAgentExec({
        impID: answer.impID,
        name: answer.name,
        caller,
        tty: start.request.tty,
        command: start.request.argv[0] ?? '',
      });
    }

    return answer;
  } catch (error) {
    record('INTERNAL_SERVER_ERROR');
    throw error;
  }
}

function pickAuditName(start: ProgramStart): string {
  return match(start)
    .with({ kind: 'attach' }, () => 'attach')
    .with({ kind: 'copy' }, () => 'cp')
    .with({ kind: 'agent' }, () => 'exec-agent')
    .with({ kind: 'program' }, { kind: 'session' }, (exec) =>
      exec.request.tty ? 'console' : 'exec',
    )
    .exhaustive();
}

// The core answers for a parked or a claimed imp before it runs the check of an open. So the check
// runs here first, or that answer would tell a caller of an imp that it can't see.
async function openNamed(
  deps: ProgramAccess,
  grant: ExecGrant,
  opening: ClientOpening,
  id: ImpID,
): Promise<ProgramStream | Refused> {
  const by = makeOpenCheck(deps.access, grant, opening.start);

  const refused = await deps.checkStoredImp(id, by);

  return (
    refused ??
    deps.openProgram(grant.caller, id, by, {
      start: opening.start,
      wakes: opening.wakes,
      needsSetUp: opening.needsSetUp,
      signal: opening.signal,
    })
  );
}

// A tool and an exec in the agent run as root, which the "exec" scope and a ticket never reach.
function makeOpenCheck(
  access: Pick<ProgramAccess['access'], 'checkImp' | 'checkHost'>,
  grant: ExecGrant,
  start: ProgramStart,
): Check {
  const checkExec = access.checkImp(grant.caller, { scope: 'exec' });

  const checkRoot = match(start.kind)
    .with('copy', () => access.checkImp(grant.caller, { scope: 'manage' }))
    .with('agent', () => access.checkHost(grant.caller, 'manage'))
    .with('program', 'session', 'attach', () => null)
    .exhaustive();

  return async (trx, imp) => {
    const refused = await checkExec(trx, imp);

    if (refused !== null) {
      return refused;
    }

    if (grant.impID !== null && grant.impID !== imp.id) {
      return buildRefused('FORBIDDEN', 'the exec ticket is for another imp');
    }

    if (checkRoot === null) {
      return null;
    }

    if (grant.impID === null) {
      return checkRoot(trx, imp);
    }

    const what = start.kind === 'copy' ? 'a tool' : 'an exec in the agent';

    return buildRefused('FORBIDDEN', `an exec ticket cannot run ${what}`);
  };
}
