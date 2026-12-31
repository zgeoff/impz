import { PUBLIC as part0 } from './access/public';
import { PUBLIC as part1 } from './commands/public';
import { PUBLIC as part2 } from './events-and-operations/public';
import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part4 } from './guest-services/public';
import { PUBLIC as part5 } from './host-upkeep/public';
import { PUBLIC as part6 } from './https/public';
import { PUBLIC as part7 } from './idle-sleep/public';
import { PUBLIC as part8 } from './image-builds/public';
import { PUBLIC as part9 } from './images/public';
import { PUBLIC as part10 } from './leases/public';
import { PUBLIC as part11 } from './network-policy/public';
import { PUBLIC as part12 } from './programs/public';
import { PUBLIC as part13 } from './secrets-and-grants/public';
import { PUBLIC as part14 } from './sessions/public';
import { PUBLIC as part15 } from './sign-in/public';
import { PUBLIC as part16 } from './ssh/public';
import { PUBLIC as part17 } from './telemetry/public';
import { PUBLIC as part18 } from './tunnels/public';
import { PUBLIC as part19 } from './wake-proxy/public';
import { PUBLIC as part20 } from './watchdog/public';

export const publicParts = {
  access: part0,
  commands: part1,
  'events-and-operations': part2,
  'guest-activity': part3,
  'guest-services': part4,
  'host-upkeep': part5,
  https: part6,
  'idle-sleep': part7,
  'image-builds': part8,
  images: part9,
  leases: part10,
  'network-policy': part11,
  programs: part12,
  'secrets-and-grants': part13,
  sessions: part14,
  'sign-in': part15,
  ssh: part16,
  telemetry: part17,
  tunnels: part18,
  'wake-proxy': part19,
  watchdog: part20,
} as const;

export const partFlagGaps = { leases: publicParts.leases.flags.leases } as const;

export const partErrors = {
  NAME_RESERVED: publicParts['guest-services'].errors.NAME_RESERVED,
  BUILD_FAILED: publicParts['image-builds'].errors.BUILD_FAILED,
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
  NAME_RESERVED: publicParts['guest-services'].errors.NAME_RESERVED.status,
  BUILD_FAILED: publicParts['image-builds'].errors.BUILD_FAILED.status,
  LEASED: publicParts.leases.errors.LEASED.status,
  LEASE_NOT_HELD: publicParts.leases.errors.LEASE_NOT_HELD.status,
  BUSY: 409,
  HOST_NEEDS_REBOOT: 503,
  VM_ALIVE: 409,
  START_FAILED: 500,
  HOOK_SILENT: 504,
};

export const procedureOwners = {
  'tokens.list': 'access',
  'tokens.create': 'access',
  'tokens.update': 'access',
  'tokens.remove': 'access',
  'tokens.addKey': 'access',
  'tokens.removeKey': 'access',
  'tokens.whoami': 'access',
  'audit.calls': 'access',
  'exec.ticket': 'commands',
  'files.write': 'commands',
  'files.remove': 'commands',
  'operations.get': 'events-and-operations',
  'operations.list': 'events-and-operations',
  'operations.wait': 'events-and-operations',
  'operations.cancel': 'events-and-operations',
  'events.snapshot': 'events-and-operations',
  'events.stream': 'events-and-operations',
  'events.list': 'events-and-operations',
  'services.list': 'guest-services',
  'services.add': 'guest-services',
  'services.remove': 'guest-services',
  'services.restart': 'guest-services',
  'services.logs': 'guest-services',
  'system.info': 'host-upkeep',
  'system.features': 'host-upkeep',
  'system.fits': 'host-upkeep',
  'system.gc': 'host-upkeep',
  'system.copyDatabase': 'host-upkeep',
  'images.build': 'image-builds',
  'images.buildStream': 'image-builds',
  'images.builds': 'image-builds',
  'leases.acquire': 'leases',
  'leases.renew': 'leases',
  'leases.release': 'leases',
  'leases.list': 'leases',
  'imps.hold': 'leases',
  'secrets.add': 'secrets-and-grants',
  'secrets.list': 'secrets-and-grants',
  'secrets.refresh': 'secrets-and-grants',
  'secrets.remove': 'secrets-and-grants',
  'grants.add': 'secrets-and-grants',
  'grants.remove': 'secrets-and-grants',
  'grants.listNames': 'secrets-and-grants',
  'grants.list': 'secrets-and-grants',
  'sessions.list': 'sessions',
  'sessions.kill': 'sessions',
  'sessions.logs': 'sessions',
  'sessions.readLog': 'sessions',
  'sessions.removeLog': 'sessions',
  'auth.client.list': 'sign-in',
  'auth.client.add': 'sign-in',
  'auth.client.update': 'sign-in',
  'auth.client.remove': 'sign-in',
  'auth.grant.list': 'sign-in',
  'auth.grant.remove': 'sign-in',
  'auth.passkey.list': 'sign-in',
  'auth.passkey.enroll': 'sign-in',
  'auth.passkey.remove': 'sign-in',
  'auth.passkey.reset': 'sign-in',
  'auth.login': 'sign-in',
  'auth.logout': 'sign-in',
} as const;
