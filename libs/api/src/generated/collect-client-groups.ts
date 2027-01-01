import type { RouterContractClient } from '@orpc/contract';
import type { callerContract } from './caller-contract';

type Group =
  | 'audit'
  | 'auth'
  | 'backups'
  | 'checkpoints'
  | 'events'
  | 'exec'
  | 'files'
  | 'grants'
  | 'hosts'
  | 'identity'
  | 'images'
  | 'imps'
  | 'leases'
  | 'moves'
  | 'networks'
  | 'operations'
  | 'secrets'
  | 'services'
  | 'sessions'
  | 'system'
  | 'templates'
  | 'tokens';

export function collectClientGroups<T extends Record<Group, unknown>>(rpc: T): Pick<T, Group> {
  return {
    audit: rpc.audit,
    auth: rpc.auth,
    backups: rpc.backups,
    checkpoints: rpc.checkpoints,
    events: rpc.events,
    exec: rpc.exec,
    files: rpc.files,
    grants: rpc.grants,
    hosts: rpc.hosts,
    identity: rpc.identity,
    images: rpc.images,
    imps: rpc.imps,
    leases: rpc.leases,
    moves: rpc.moves,
    networks: rpc.networks,
    operations: rpc.operations,
    secrets: rpc.secrets,
    services: rpc.services,
    sessions: rpc.sessions,
    system: rpc.system,
    templates: rpc.templates,
    tokens: rpc.tokens,
  };
}

type CallerClient = RouterContractClient<typeof callerContract>;

interface TicketSource {
  readonly rpc: CallerClient;
  readonly unavailable: null;
}

export function readExecTicket(source: TicketSource): CallerClient['exec']['ticket'] | null {
  return source.rpc.exec.ticket;
}
