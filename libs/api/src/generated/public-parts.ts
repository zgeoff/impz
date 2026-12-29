import * as z from 'zod';
import { PUBLIC as part0 } from './access/public';
import { PUBLIC as part1 } from './commands/public';
import { PUBLIC as part2 } from './events-and-operations/public';
import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part4 } from './https/public';
import { PUBLIC as part5 } from './images/public';
import { PUBLIC as part6 } from './leases/public';
import { PUBLIC as part7 } from './programs/public';
import { PUBLIC as part8 } from './sessions/public';
import { PUBLIC as part9 } from './ssh/public';
import { PUBLIC as part10 } from './tunnels/public';
import { PUBLIC as part11 } from './wake-proxy/public';

export const publicParts = {
  access: part0,
  commands: part1,
  'events-and-operations': part2,
  'guest-activity': part3,
  https: part4,
  images: part5,
  leases: part6,
  programs: part7,
  sessions: part8,
  ssh: part9,
  tunnels: part10,
  'wake-proxy': part11,
} as const;

export const partFlagSchemas = { leases: z.boolean().optional() };
export const partFlagGaps = { leases: publicParts.leases.flags.leases } as const;

export const partFields = {
  inner: publicParts['guest-activity'].impFields.inner,
  leases: publicParts.leases.impFields.leases,
  sessions: publicParts.sessions.impFields.sessions,
};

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
  'exec.ticket': 'commands',
  'files.write': 'commands',
  'files.remove': 'commands',
  'leases.acquire': 'leases',
  'leases.renew': 'leases',
  'leases.release': 'leases',
  'leases.list': 'leases',
  'imps.hold': 'leases',
  'sessions.list': 'sessions',
  'sessions.kill': 'sessions',
  'sessions.logs': 'sessions',
  'sessions.readLog': 'sessions',
  'sessions.removeLog': 'sessions',
} as const;
