import type { Clock } from '@zgeoff/std';
import type { PartAccess } from '../api/types';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import type { openTableCore } from '../core/tables/open-table-core';
import { createMoves } from '../features/moves/create-moves';
import { GENERATED_TABLES } from '../features/moves/generated-tables';
import type { Rows } from '../features/moves/generated-tables';
import { buildPeerRanges } from '../features/moves/peers/build-peer-ranges';
import type { PeerSigner } from '../features/moves/peers/peer-signer';
import type { PeerDeps } from '../features/moves/peers/send-to-peer';
import { createMoveTickets } from '../features/moves/tickets/create-move-tickets';
import type { MoveTicketsDeps } from '../features/moves/tickets/create-move-tickets';
import { createPeerHandler } from '../features/moves/tickets/create-peer-handler';
import type { PeerHandlerDeps } from '../features/moves/tickets/create-peer-handler';
import { createTicketQueries } from '../features/moves/tickets/create-ticket-queries';
import { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
import type { HostSelf } from '../features/moves/trust/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createCallerChecks } from '../services/access/create-caller-checks';
import type { PART_COLUMNS } from './generated-parts/part-columns';

export type {
  ArrivalHost,
  ArrivedImp,
  ArrivedMemory,
  DepartedMemory,
  DepartingImp,
  DepartureHost,
  MemoryPaths,
  WantedName,
} from '../features/moves/tickets/types';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

interface MovesCore extends Pick<Tables, 'imps' | 'openTables' | 'transact'> {
  readonly readCredential: PartAccess['readCredential'];
  readonly stopping: AbortSignal;
  readonly self: HostSelf;
  readonly testCidr: string | null;
  readonly clock: Pick<Clock, 'now' | 'schedule' | 'sleep'>;
}

export interface TicketHost
  extends
    Omit<
      MoveTicketsDeps,
      'log' | 'peer' | 'readTrustEnd' | 'readTrusted' | 'stopping' | 'tables' | 'transact'
    >,
    Pick<PeerHandlerDeps, 'readPeerUrl' | 'recordCall'> {
  readonly peer: Omit<PeerDeps, 'signer'> & Pick<PeerSigner, 'sign'>;
}

export function assembleMoves(core: MovesCore, host: TicketHost) {
  const tables = core.openTables<Rows>(GENERATED_TABLES);
  const self = core.self;
  const clock = core.clock;
  const isPeerAddress = buildPeerRanges(core.testCidr).isAllowed;
  const readSelf = () => self;

  const trust = createTrustBundle({
    tables,
    transact: core.transact,
    readSelf,
    logUnreadable: (issuer) => {
      getImpdLogger('api').error(
        'trusted issuer {issuer} is not a host with keys, so it is left out',
        { issuer },
      );
    },
  });

  const { sign, ...peer } = host.peer;
  const log = buildMoveLog();

  const signer: PeerSigner = {
    issuer: self.issuer,
    sign,
    readIssuer: trust.readTrusted,
    now: host.nowMs,
  };

  const tickets = createMoveTickets({
    ...host,
    peer: { ...peer, signer },
    tables,
    transact: core.transact,
    readTrusted: trust.readTrusted,
    readTrustEnd: trust.readTrustEnd,
    stopping: core.stopping,
    log,
  });

  // answers a request of another host from the address that sent it
  const respond = createPeerHandler({
    tickets,
    signer,
    readPeerUrl: host.readPeerUrl,
    isPeerAddress,
    readTrustEnd: trust.readTrustEnd,
    recordCall: host.recordCall,
    nowMs: host.nowMs,
    log,
  });

  const checks = createCallerChecks({
    readCredential: core.readCredential,
    now: () => clock.now(),
  });

  const part = createMoves({
    readSelf,
    clock,
    isPeerAddress,
    readImp: core.imps.readImp,
    readCaller: checks.readCaller,
    formatCaller: (principal) => (principal.canOwn ? formatOperationPrincipal(principal.id) : null),
    trust,
    queries: createTicketQueries({ tables, nowMs: () => clock.now() }),
    tickets,
    answerPeer: respond,
    stopping: core.stopping,
  });

  return { part, tickets, respond };
}

function buildMoveLog(): MoveTicketsDeps['log'] {
  const logger = getImpdLogger('move');

  return {
    info: (message, fields) => {
      logger.info(message, fields ?? {});
    },
    warn: (message, fields) => {
      logger.warning(message, fields ?? {});
    },
    error: (message, fields) => {
      logger.error(message, fields ?? {});
    },
  };
}
