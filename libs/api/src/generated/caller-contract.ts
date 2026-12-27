import { bindProcedure } from '../contract/bind-procedure';
import { callerContract as legacyCallerContract } from '../contract/caller-contract';
import { IMP_ERRORS } from '../contract/imp-errors';
import { ImpSchema } from '../schemas/imp-schema';
import { publicParts } from './public-parts';

export const callerContract = {
  ...legacyCallerContract,
  leases: {
    acquire: bindProcedure(
      publicParts.leases.procedures.leases.acquire,
      publicParts.leases.procedures.leases.acquire.output,
      {
        BUSY: IMP_ERRORS.BUSY,
        DISK_FULL: IMP_ERRORS.DISK_FULL,
        FORBIDDEN: IMP_ERRORS.FORBIDDEN,
        HOOK_SILENT: IMP_ERRORS.HOOK_SILENT,
        HOST_NEEDS_REBOOT: IMP_ERRORS.HOST_NEEDS_REBOOT,
        MOVING: IMP_ERRORS.MOVING,
        NOT_FOUND: IMP_ERRORS.NOT_FOUND,
        PARKED: IMP_ERRORS.PARKED,
        PRECONDITION_FAILED: IMP_ERRORS.PRECONDITION_FAILED,
        RAM_BUDGET_EXCEEDED: IMP_ERRORS.RAM_BUDGET_EXCEEDED,
        SERVICE_UNAVAILABLE: IMP_ERRORS.SERVICE_UNAVAILABLE,
        START_FAILED: IMP_ERRORS.START_FAILED,
        UNAUTHORIZED: IMP_ERRORS.UNAUTHORIZED,
        VM_ALIVE: IMP_ERRORS.VM_ALIVE,
      },
    ),
    renew: bindProcedure(
      publicParts.leases.procedures.leases.renew,
      publicParts.leases.procedures.leases.renew.output,
      {
        BUSY: IMP_ERRORS.BUSY,
        FORBIDDEN: IMP_ERRORS.FORBIDDEN,
        LEASE_NOT_HELD: IMP_ERRORS.LEASE_NOT_HELD,
        MOVING: IMP_ERRORS.MOVING,
        NOT_FOUND: IMP_ERRORS.NOT_FOUND,
        PARKED: IMP_ERRORS.PARKED,
        PRECONDITION_FAILED: IMP_ERRORS.PRECONDITION_FAILED,
        SERVICE_UNAVAILABLE: IMP_ERRORS.SERVICE_UNAVAILABLE,
        UNAUTHORIZED: IMP_ERRORS.UNAUTHORIZED,
      },
    ),
    release: bindProcedure(
      publicParts.leases.procedures.leases.release,
      publicParts.leases.procedures.leases.release.output,
      {
        BUSY: IMP_ERRORS.BUSY,
        FORBIDDEN: IMP_ERRORS.FORBIDDEN,
        MOVING: IMP_ERRORS.MOVING,
        NOT_FOUND: IMP_ERRORS.NOT_FOUND,
        PARKED: IMP_ERRORS.PARKED,
        PRECONDITION_FAILED: IMP_ERRORS.PRECONDITION_FAILED,
        SERVICE_UNAVAILABLE: IMP_ERRORS.SERVICE_UNAVAILABLE,
        UNAUTHORIZED: IMP_ERRORS.UNAUTHORIZED,
      },
    ),
    list: bindProcedure(
      publicParts.leases.procedures.leases.list,
      publicParts.leases.procedures.leases.list.output,
      {
        FORBIDDEN: IMP_ERRORS.FORBIDDEN,
        NOT_FOUND: IMP_ERRORS.NOT_FOUND,
        UNAUTHORIZED: IMP_ERRORS.UNAUTHORIZED,
      },
    ),
  },
  imps: {
    ...legacyCallerContract.imps,
    hold: bindProcedure(publicParts.leases.procedures.imps.hold, ImpSchema, {
      BUSY: IMP_ERRORS.BUSY,
      DISK_FULL: IMP_ERRORS.DISK_FULL,
      FORBIDDEN: IMP_ERRORS.FORBIDDEN,
      HOOK_SILENT: IMP_ERRORS.HOOK_SILENT,
      HOST_NEEDS_REBOOT: IMP_ERRORS.HOST_NEEDS_REBOOT,
      MOVING: IMP_ERRORS.MOVING,
      NOT_FOUND: IMP_ERRORS.NOT_FOUND,
      PARKED: IMP_ERRORS.PARKED,
      PRECONDITION_FAILED: IMP_ERRORS.PRECONDITION_FAILED,
      RAM_BUDGET_EXCEEDED: IMP_ERRORS.RAM_BUDGET_EXCEEDED,
      SERVICE_UNAVAILABLE: IMP_ERRORS.SERVICE_UNAVAILABLE,
      START_FAILED: IMP_ERRORS.START_FAILED,
      UNAUTHORIZED: IMP_ERRORS.UNAUTHORIZED,
      VM_ALIVE: IMP_ERRORS.VM_ALIVE,
    }),
  },
};
