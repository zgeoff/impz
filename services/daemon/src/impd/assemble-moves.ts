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
import type { MoveTickets, MoveTicketsDeps } from '../features/moves/tickets/create-move-tickets';
import { createPeerHandler } from '../features/moves/tickets/create-peer-handler';
import type { PeerHandler, PeerHandlerDeps } from '../features/moves/tickets/create-peer-handler';
import { createTicketQueries } from '../features/moves/tickets/create-ticket-queries';
import { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createCallerChecks } from '../services/access/create-caller-checks';
import { createLateParts } from './create-late-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import type { MovesAssembly } from './types';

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
  readonly moves: MovesAssembly;
  readonly stopping: AbortSignal;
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

export interface OpenedMoves {
  readonly tickets: MoveTickets;

  // answers a request of another host from the address that sent it
  readonly respond: PeerHandler;
}

// The tickets open once the imps exist, which is before any call, hook or loop of the part runs.
export function assembleMoves(core: MovesCore) {
  const tables = core.openTables<Rows>(GENERATED_TABLES);
  const opened = createLateParts<OpenedMoves>('the tickets of moves open before their part runs');
  const assembly = core.moves;
  const isPeerAddress = buildPeerRanges(assembly.testCidr).isAllowed;

  const trust = createTrustBundle({
    tables,
    transact: core.transact,
    readSelf: assembly.readSelf,
    logUnreadable: (issuer) => {
      getImpdLogger('api').error(
        'trusted issuer {issuer} is not a host with keys, so it is left out',
        { issuer },
      );
    },
  });

  return {
    openTickets: (host: TicketHost): OpenedMoves => {
      const { sign, ...peer } = host.peer;
      const log = buildMoveLog();
      const self = assembly.readSelf();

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

      opened.attach({ tickets, respond });

      return { tickets, respond };
    },
    part: createMoves({
      readSelf: assembly.readSelf,
      clock: assembly.clock,
      isPeerAddress,
      readImp: core.imps.readImp,
      readCaller: createCallerChecks({
        readCredential: core.readCredential,
        now: () => assembly.clock.now(),
      }).readCaller,
      formatCaller: (principal) =>
        principal.canOwn ? formatOperationPrincipal(principal.id) : null,
      trust,
      queries: createTicketQueries({ tables, nowMs: () => assembly.clock.now() }),
      readTickets: () => opened.read().tickets,
      answerPeer: (request, address) => opened.read().respond(request, address),
      stopping: core.stopping,
    }),
  };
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
