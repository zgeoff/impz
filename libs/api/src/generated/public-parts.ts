import * as z from 'zod';
import { PUBLIC as part0 } from './leases/public';

export const publicParts = { leases: part0 } as const;
export const partFlagSchemas = { leases: z.boolean().optional() };
export const partFlagGaps = { leases: publicParts.leases.flags.leases } as const;
export const partFields = { leases: publicParts.leases.impFields.leases };

export const partErrors = {
  LEASED: publicParts.leases.errors.LEASED,
  LEASE_NOT_HELD: publicParts.leases.errors.LEASE_NOT_HELD,
  UNAUTHORIZED: { message: 'UNAUTHORIZED' },
  BUSY: { message: 'BUSY' },
  HOST_NEEDS_REBOOT: { message: 'HOST_NEEDS_REBOOT' },
  VM_ALIVE: { message: 'VM_ALIVE' },
  START_FAILED: { message: 'START_FAILED' },
  HOOK_SILENT: { message: 'HOOK_SILENT' },
};

export const partStopErrors = { LEASED: partErrors.LEASED };

export const partStatuses = {
  LEASED: publicParts.leases.errors.LEASED.status,
  LEASE_NOT_HELD: publicParts.leases.errors.LEASE_NOT_HELD.status,
  BUSY: 409,
  HOST_NEEDS_REBOOT: 503,
  VM_ALIVE: 409,
  START_FAILED: 500,
  HOOK_SILENT: 504,
};

export const procedureOwners = {
  'leases.acquire': 'leases',
  'leases.renew': 'leases',
  'leases.release': 'leases',
  'leases.list': 'leases',
  'imps.hold': 'leases',
} as const;
