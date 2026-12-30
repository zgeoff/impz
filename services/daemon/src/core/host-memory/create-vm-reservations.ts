import { VM_DEADLINES } from '../../platform/process/vm-deadlines';
import type { AdmissionRequest } from '../../vm/imps-contract/memory-admission';

interface Reservation {
  readonly mib: number;
  readonly until: number;
}

type HeldReservation = Reservation & { readonly beforeGrow?: Reservation | null };

// A booting or waking imp counts as awake only once its agent answers, and its VM then shows a small
// RSS for some seconds, so its reservation counts until the measurement catches up.
const RESERVATION_TTL_MS = VM_DEADLINES.agentMs + 10_000;

export function createVmReservations(now: () => number) {
  const reservations = new Map<string, HeldReservation>();

  return {
    listVMs: (): string[] => [...reservations.keys()],
    getMib: (vmID: string, atMs = now()): number => {
      const reservation = reservations.get(vmID);

      return reservation !== undefined &&
        (reservation.beforeGrow !== undefined || reservation.until >= atMs)
        ? reservation.mib
        : 0;
    },
    recordStart: (request: Readonly<AdmissionRequest>): void => {
      reservations.set(request.vmId, {
        mib: request.reserveMib,

        // A start may wait for its disk before it launches, and nothing measures it until then.
        until: request.handle === undefined ? Number.POSITIVE_INFINITY : now() + RESERVATION_TTL_MS,
      });
    },
    observeLaunch: (vmID: string): void => {
      const reservation = reservations.get(vmID);

      if (reservation !== undefined) {
        reservations.set(vmID, { ...reservation, until: now() + RESERVATION_TTL_MS });
      }
    },
    recordGrow: (vmID: string, mib: number): void => {
      const before = reservations.get(vmID);

      reservations.set(vmID, {
        mib,
        until: now() + RESERVATION_TTL_MS,
        beforeGrow: before === undefined ? null : { mib: before.mib, until: before.until },
      });
    },
    keepGrow: (vmID: string): void => {
      const current = reservations.get(vmID);

      if (current?.beforeGrow !== undefined) {
        reservations.set(vmID, { mib: current.mib, until: current.until });
      }
    },
    releaseGrow: (vmID: string): void => {
      const reservation = reservations.get(vmID);

      if (reservation?.beforeGrow === undefined) {
        return;
      }

      if (reservation.beforeGrow === null) {
        reservations.delete(vmID);
      } else {
        reservations.set(vmID, reservation.beforeGrow);
      }
    },
    transfer: (previousVMID: string, vmID: string): void => {
      const reservation = reservations.get(previousVMID);

      reservations.delete(previousVMID);

      if (reservation !== undefined && !reservations.has(vmID)) {
        reservations.set(vmID, reservation);
      }
    },
    release: (vmID: string): void => {
      reservations.delete(vmID);
    },
  };
}
