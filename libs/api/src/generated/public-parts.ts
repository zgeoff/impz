import { PUBLIC as part0 } from './access/public';
import { PUBLIC as part1 } from './backups/public';
import { PUBLIC as part2 } from './checkpoints/public';
import { PUBLIC as part3 } from './commands/public';
import { PUBLIC as part4 } from './credential-broker/public';
import { PUBLIC as part5 } from './dashboard/public';
import { PUBLIC as part6 } from './events-and-operations/public';
import { PUBLIC as part7 } from './forks/public';
import { PUBLIC as part8 } from './guest-activity/public';
import { PUBLIC as part9 } from './guest-services/public';
import { PUBLIC as part10 } from './host-upkeep/public';
import { PUBLIC as part11 } from './https/public';
import { PUBLIC as part12 } from './idle-sleep/public';
import { PUBLIC as part13 } from './image-builds/public';
import { PUBLIC as part14 } from './images/public';
import { PUBLIC as part15 } from './leases/public';
import { PUBLIC as part16 } from './mcp/public';
import { PUBLIC as part17 } from './moves/public';
import { PUBLIC as part18 } from './network-policy/public';
import { PUBLIC as part19 } from './programs/public';
import { PUBLIC as part20 } from './public-exposure/public';
import { PUBLIC as part21 } from './secrets-and-grants/public';
import { PUBLIC as part22 } from './sessions/public';
import { PUBLIC as part23 } from './sign-in/public';
import { PUBLIC as part24 } from './ssh/public';
import { PUBLIC as part25 } from './tailnet-names/public';
import { PUBLIC as part26 } from './telemetry/public';
import { PUBLIC as part27 } from './tunnels/public';
import { PUBLIC as part28 } from './wake-proxy/public';
import { PUBLIC as part29 } from './watchdog/public';

export const publicParts = {
  access: part0,
  backups: part1,
  checkpoints: part2,
  commands: part3,
  'credential-broker': part4,
  dashboard: part5,
  'events-and-operations': part6,
  forks: part7,
  'guest-activity': part8,
  'guest-services': part9,
  'host-upkeep': part10,
  https: part11,
  'idle-sleep': part12,
  'image-builds': part13,
  images: part14,
  leases: part15,
  mcp: part16,
  moves: part17,
  'network-policy': part18,
  programs: part19,
  'public-exposure': part20,
  'secrets-and-grants': part21,
  sessions: part22,
  'sign-in': part23,
  ssh: part24,
  'tailnet-names': part25,
  telemetry: part26,
  tunnels: part27,
  'wake-proxy': part28,
  watchdog: part29,
} as const;

export const partFlagGaps = {
  backups: publicParts.backups.flags.backups,
  secretIdentity: publicParts['credential-broker'].flags.secretIdentity,
  memoryForks: publicParts.forks.flags.memoryForks,
  leases: publicParts.leases.flags.leases,
} as const;

export const partErrors = {
  BROKER_NOT_READY: publicParts['credential-broker'].errors.BROKER_NOT_READY,
  NAME_RESERVED: publicParts['guest-services'].errors.NAME_RESERVED,
  BUILD_FAILED: publicParts['image-builds'].errors.BUILD_FAILED,
  LEASED: publicParts.leases.errors.LEASED,
  LEASE_NOT_HELD: publicParts.leases.errors.LEASE_NOT_HELD,
  MOVING: publicParts.moves.errors.MOVING,
  MOVED: publicParts.moves.errors.MOVED,
  ARRIVING: publicParts.moves.errors.ARRIVING,
  COLD: publicParts.moves.errors.COLD,
  ON_NETWORK: publicParts.moves.errors.ON_NETWORK,
  NEVER_WOKEN: publicParts.moves.errors.NEVER_WOKEN,
  PEER_UNREACHABLE: publicParts.moves.errors.PEER_UNREACHABLE,
  TOO_MANY_MOVES: publicParts.moves.errors.TOO_MANY_MOVES,
  UNTRUSTED_HOST: publicParts.moves.errors.UNTRUSTED_HOST,
  FIREWALL_REFUSED: publicParts['network-policy'].errors.FIREWALL_REFUSED,
  POLICY_NOT_IN_FORCE: publicParts['network-policy'].errors.POLICY_NOT_IN_FORCE,
  UNAUTHORIZED: { message: 'UNAUTHORIZED' },
  BUSY: { message: 'BUSY' },
  HOST_NEEDS_REBOOT: { message: 'HOST_NEEDS_REBOOT' },
  VM_ALIVE: { message: 'VM_ALIVE' },
  START_FAILED: { message: 'START_FAILED' },
  HOOK_SILENT: { message: 'HOOK_SILENT' },
  IN_USE: { message: 'IN_USE' },
};

export const partClaimErrors = {
  MOVING: partErrors.MOVING,
  MOVED: partErrors.MOVED,
  ARRIVING: partErrors.ARRIVING,
};

export const partStopErrors = { LEASED: partErrors.LEASED };

export const partStatuses = {
  BROKER_NOT_READY: publicParts['credential-broker'].errors.BROKER_NOT_READY.status,
  NAME_RESERVED: publicParts['guest-services'].errors.NAME_RESERVED.status,
  BUILD_FAILED: publicParts['image-builds'].errors.BUILD_FAILED.status,
  LEASED: publicParts.leases.errors.LEASED.status,
  LEASE_NOT_HELD: publicParts.leases.errors.LEASE_NOT_HELD.status,
  MOVING: publicParts.moves.errors.MOVING.status,
  MOVED: publicParts.moves.errors.MOVED.status,
  ARRIVING: publicParts.moves.errors.ARRIVING.status,
  COLD: publicParts.moves.errors.COLD.status,
  ON_NETWORK: publicParts.moves.errors.ON_NETWORK.status,
  NEVER_WOKEN: publicParts.moves.errors.NEVER_WOKEN.status,
  PEER_UNREACHABLE: publicParts.moves.errors.PEER_UNREACHABLE.status,
  TOO_MANY_MOVES: publicParts.moves.errors.TOO_MANY_MOVES.status,
  UNTRUSTED_HOST: publicParts.moves.errors.UNTRUSTED_HOST.status,
  FIREWALL_REFUSED: publicParts['network-policy'].errors.FIREWALL_REFUSED.status,
  POLICY_NOT_IN_FORCE: publicParts['network-policy'].errors.POLICY_NOT_IN_FORCE.status,
  BUSY: 409,
  HOST_NEEDS_REBOOT: 503,
  VM_ALIVE: 409,
  START_FAILED: 500,
  HOOK_SILENT: 504,
  IN_USE: 409,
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
  'backups.run': 'backups',
  'backups.list': 'backups',
  'backups.restore': 'backups',
  'backups.check': 'backups',
  'checkpoints.create': 'checkpoints',
  'checkpoints.list': 'checkpoints',
  'checkpoints.restore': 'checkpoints',
  'checkpoints.remove': 'checkpoints',
  'checkpoints.pin': 'checkpoints',
  'checkpoints.unpin': 'checkpoints',
  'checkpoints.listDetails': 'checkpoints',
  'checkpoints.listKept': 'checkpoints',
  'checkpoints.unpinKept': 'checkpoints',
  'exec.ticket': 'commands',
  'files.write': 'commands',
  'files.remove': 'commands',
  'audit.list': 'credential-broker',
  'audit.refused': 'credential-broker',
  'identity.jwks': 'credential-broker',
  'identity.stageKey': 'credential-broker',
  'operations.get': 'events-and-operations',
  'operations.list': 'events-and-operations',
  'operations.wait': 'events-and-operations',
  'operations.cancel': 'events-and-operations',
  'events.snapshot': 'events-and-operations',
  'events.stream': 'events-and-operations',
  'events.list': 'events-and-operations',
  'imps.fork': 'forks',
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
  'images.list': 'images',
  'images.add': 'images',
  'images.addStream': 'images',
  'images.remove': 'images',
  'images.pin': 'images',
  'images.unpin': 'images',
  'images.alias': 'images',
  'images.unalias': 'images',
  'leases.acquire': 'leases',
  'leases.renew': 'leases',
  'leases.release': 'leases',
  'leases.list': 'leases',
  'imps.hold': 'leases',
  'moves.send': 'moves',
  'moves.status': 'moves',
  'moves.list': 'moves',
  'moves.abort': 'moves',
  'hosts.readKey': 'moves',
  'hosts.checkTrust': 'moves',
  'hosts.listTrusted': 'moves',
  'hosts.trust': 'moves',
  'hosts.untrust': 'moves',
  'imps.policy': 'network-policy',
  'imps.setPolicy': 'network-policy',
  'networks.list': 'network-policy',
  'networks.create': 'network-policy',
  'networks.remove': 'network-policy',
  'networks.join': 'network-policy',
  'networks.warnings': 'network-policy',
  'networks.leave': 'network-policy',
  'imps.expose': 'public-exposure',
  'imps.unexpose': 'public-exposure',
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
