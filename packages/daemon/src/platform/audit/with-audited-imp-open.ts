import type { ImpRecord } from '../db/list-imps';
import type { ImpTarget } from '../db/read-imp-by-target';
import type { AuditActor, Principal } from '../principal/types';
import { toAuditedImp, withAuditedOpen } from './api-audit';
import type { ApiAudit } from './api-audit';

interface AuditedImpOpenDeps {
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readImp: (name: string) => Promise<ImpRecord | undefined>;
  readonly now: () => number;
}

interface AuditedImpOpen {
  readonly procedure: string;
  readonly actor: AuditActor;

  // a plain name, which reads the imp with no project that holds it
  readonly name: string;

  // the principal behind the call, which the open checks is still live; a call from impd itself
  // has none
  readonly caller?: Readonly<Principal>;
}

// Reads the imp a name holds once, records the call against it, and opens on it by its ID, so a name
// that moves to another imp in between fails the open as not found. A name that held no imp opens on
// a target no read finds; a read that fails opens nothing and still leaves its row.
export async function withAuditedImpOpen<T>(
  deps: Readonly<AuditedImpOpenDeps>,
  call: Readonly<AuditedImpOpen>,
  open: (target: Readonly<ImpTarget>) => Promise<T>,
): Promise<T> {
  const startedAt = deps.now();

  const read = await deps.readImp(call.name).then(
    (imp) => ({ imp, failure: null }),
    (error: unknown) => ({ imp: undefined, failure: { error } }),
  );

  const audited = {
    procedure: call.procedure,
    actor: call.actor,
    imp: toAuditedImp(call.name, read.imp),
    startedAt,
  };

  return withAuditedOpen(deps.audit, audited, async () => {
    if (read.failure !== null) {
      throw read.failure.error;
    }

    const target: ImpTarget =
      read.imp === undefined
        ? { kind: 'none', name: call.name }
        : {
            kind: 'resolved',
            imp: read.imp,
            ...(call.caller !== undefined && { caller: call.caller }),
          };

    const opened = await open(target);

    return opened;
  });
}
