import type { VmRam } from '../../vm/host/host-resources';
import type { AwakeImp, LiveReservation } from './types';

interface SampleDeps {
  readonly excludeVMID: string | null;
  readonly listAwake: () => Promise<AwakeImp[]>;
  readonly readRam: (imp: AwakeImp) => Promise<VmRam | null>;
  readonly now: () => number;
  readonly readReservations: (atMs: number) => readonly LiveReservation[];
  readonly getUnseenMaxMib: (vmID: string) => number;
}

export async function readUsageSample(deps: SampleDeps) {
  const { expired: firstExpired, ...first } = await readSample(deps);

  if (firstExpired.length === 0) {
    return first;
  }

  const { expired, ...sample } = await readSample(deps);

  if (expired.length === 0) {
    return sample;
  }

  const reservations = new Map(
    sample.reservations.map((reservation) => [reservation.id, reservation]),
  );

  // A second expiry can leave a live VM unmeasured. Charge its bound for this sample before
  // another expiry can force a retry.
  for (const reservation of expired) {
    reservations.set(reservation.id, {
      ...reservation,
      mib: Math.max(reservation.mib, deps.getUnseenMaxMib(reservation.id)),
      isOnPool: false,
    });
  }

  return { ...sample, reservations: [...reservations.values()] };
}

async function readSample(deps: SampleDeps) {
  const beganAtMs = deps.now();

  const listed = await deps.listAwake();

  const awake = listed.filter((imp) => imp.handle.vmId !== deps.excludeVMID);

  const readings = await Promise.all(awake.map((imp) => deps.readRam(imp)));

  const reservations = deps
    .readReservations(deps.now())
    .filter((reservation) => reservation.id !== deps.excludeVMID);

  const charged = new Set([
    ...awake.map((imp) => imp.handle.vmId),
    ...reservations
      .filter((reservation) => reservation.mib > 0)
      .map((reservation) => reservation.id),
  ]);

  // A start covered before the census can spawn while another VM is being read.
  const expired = deps
    .readReservations(beganAtMs)
    .filter(
      (reservation) =>
        reservation.id !== deps.excludeVMID && reservation.mib > 0 && !charged.has(reservation.id),
    );

  return { awake, readings, reservations, expired };
}
