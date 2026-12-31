import type { ImpRecord } from '../../platform/db/list-imps';
import type { KernelFault, ObservedImpFact } from './types';

interface FaultReaderDependencies {
  readonly readOopsSeenAt: (includeBaseline: boolean) => number | null;
  readonly readCurrentBootId: () => string | null;
  readonly sampleOopsOwners?: () => void;
  readonly readOopsOwners: () => ReadonlySet<string> | null;
  readonly readVMStart?: ((impID: string, vmID: string) => number | undefined) | undefined;
}

interface FaultSample {
  readonly seenAt: number;
  readonly baseline: boolean;
  readonly bootID: string | null;
  readonly owners: ReadonlySet<string> | null;
  readonly vmID: string | null;
  readonly startedAtMs: number | undefined;
}

interface VMEnd {
  readonly kind: 'boot' | 'wake' | 'capture' | 'sleep';
  readonly vmID: string;
  readonly rowVMID: string | null;
  readonly fault: KernelFault | null;
  readonly unexpected: boolean;
  readonly committed?: ImpRecord;
}

export function createKernelFaultReader(watch: FaultReaderDependencies) {
  const launches = new Map<string, { vmID: string; order: 'before' | 'after' }>();
  const startupVMs = new Map<string, string | null>();
  const endedVMs = new Map<string, VMEnd>();

  let sample: FaultSample | null = null;

  const sampleKernelFault = (imp?: ImpRecord, vmID: string | null = imp?.vmId ?? null): void => {
    const seenAt = watch.readOopsSeenAt(true);

    if (seenAt === null) {
      sample = null;

      return;
    }

    watch.sampleOopsOwners?.();
    const owners = watch.readOopsOwners();

    sample = {
      seenAt,
      baseline: watch.readOopsSeenAt(false) === null,
      bootID: watch.readCurrentBootId(),
      owners: owners === null ? null : new Set(owners),
      vmID,
      startedAtMs:
        imp?.awakeSince === null && vmID !== null ? watch.readVMStart?.(imp.id, vmID) : undefined,
    };
  };

  const readKernelFault = (imp?: ImpRecord, recovering = false): KernelFault | null => {
    const startup = recovering || (imp !== undefined && startupVMs.get(imp.id) === imp.vmId);

    if (sample === null || (sample.baseline && !startup)) {
      return null;
    }

    return {
      bootID: sample.bootID,
      owners: sample.owners,
      seenAt: sample.seenAt,
      vmOrder: new Map([...launches.values()].map((entry) => [entry.vmID, entry.order])),
    };
  };

  const readVMFault = (
    imp: ImpRecord,
    vmID: string | null,
    end?: Readonly<{ recovered: boolean; startedAtMs?: number }>,
  ): KernelFault | null => {
    const fault = readKernelFault(imp, end?.recovered);

    if (fault === null || vmID === null) {
      return fault;
    }

    const order = fault.vmOrder?.get(vmID);

    if (order === 'after') {
      return null;
    }

    if (order === 'before' || imp.awakeSince !== null) {
      return fault;
    }

    const since = end?.startedAtMs ?? (sample?.vmID === vmID ? sample.startedAtMs : undefined);

    return since !== undefined && fault.seenAt < since ? null : fault;
  };

  const readVMEndFact = (imp: ImpRecord, change: ObservedImpFact): ObservedImpFact => {
    const end = endedVMs.get(imp.id);
    let fact = change;

    if ((change.kind === 'stopped' || change.kind === 'survivor-exited') && imp.vmId !== null) {
      const observed = end?.vmID === imp.vmId ? end : undefined;
      const supplied = observed?.fault ?? change.fault;
      const fault = supplied === undefined ? readVMFault(imp, imp.vmId) : supplied;

      fact = {
        ...change,
        unexpected: observed?.unexpected ?? change.unexpected ?? false,
        fault,
      };
    }

    if (change.kind === 'failed' && change.survivor === null) {
      if (end?.kind === 'boot' && end.rowVMID === imp.vmId) {
        fact = {
          ...change,
          endedVM: end.vmID,
          ...(end.rowVMID !== null && end.rowVMID !== end.vmID && { replacedVM: end.rowVMID }),
          unexpected: end.unexpected,
          fault: end.fault,
        };
      } else if (imp.vmId !== null) {
        fact = { ...change, fault: readVMFault(imp, imp.vmId) };
      }
    }

    return fact;
  };

  return {
    sampleKernelFault,
    readKernelFault,
    readVMEndFact,
    readVMFault,

    recordLaunch: (impID: string, vmID: string, afterFault: boolean) => {
      launches.delete(impID);

      if (afterFault) {
        launches.set(impID, { vmID, order: 'after' });
      }
    },
    rememberClearSample: (impID: string, vmID: string) => {
      launches.set(impID, { vmID, order: 'before' });
    },
    startSample: () => {
      const previous = new Map(launches);

      // The scan awaits the database and each VM. Keep any newer launch or initial
      // sample that arrived while the scan still held the previous handle.
      return (imps: readonly Pick<ImpRecord, 'id' | 'vmId' | 'state'>[], clear: boolean) => {
        for (const imp of imps) {
          if (
            clear &&
            imp.state === 'running' &&
            imp.vmId !== null &&
            launches.get(imp.id) === previous.get(imp.id)
          ) {
            launches.set(imp.id, { vmID: imp.vmId, order: 'before' });
          }

          previous.delete(imp.id);
        }

        for (const [id, entry] of previous) {
          if (launches.get(id) === entry) {
            launches.delete(id);
          }
        }
      };
    },
    rememberEnd: (id: string, end: VMEnd) => {
      endedVMs.set(id, end);
    },
    findEnd: (id: string) => endedVMs.get(id),
    forgetEnd: (id: string) => {
      endedVMs.delete(id);
    },
    rememberStartup: (imp: ImpRecord) => {
      startupVMs.set(imp.id, imp.vmId);
    },
    finishStartup: () => {
      startupVMs.clear();
    },
  };
}
