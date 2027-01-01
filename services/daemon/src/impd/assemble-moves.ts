import type { openTableCore } from '../core/tables/open-table-core';
import { createMoves } from '../features/moves/create-moves';
import { GENERATED_TABLES } from '../features/moves/generated-tables';
import type { Rows } from '../features/moves/generated-tables';
import { createMoveTickets } from '../features/moves/tickets/create-move-tickets';
import type { MoveTickets, MoveTicketsDeps } from '../features/moves/tickets/create-move-tickets';
import { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createLateParts } from './create-late-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import type { MovesAssembly } from './types';

export type { PeerDeps } from '../features/moves/peers/send-to-peer';

export type {
  ArrivalHost,
  ArrivedImp,
  ArrivedMemory,
  MemoryPaths,
  WantedName,
} from '../features/moves/tickets/types';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

interface MovesCore extends Pick<Tables, 'openTables' | 'transact'> {
  readonly moves: MovesAssembly;
}

export type TicketHost = Omit<
  MoveTicketsDeps,
  'log' | 'readTrustEnd' | 'readTrusted' | 'tables' | 'transact'
>;

const TICKETS_EVERY_MS = 5000;

// The trust list is made apart, because the peer reads need it before any part starts. The tickets
// open once the imps exist, which is before any loop starts.
export function assembleMoves(core: MovesCore) {
  const tables = core.openTables<Rows>(GENERATED_TABLES);
  const opened = createLateParts<MoveTickets>('the tickets of moves open before their loop starts');

  const trust = createTrustBundle({
    tables,
    transact: core.transact,
    readSelf: core.moves.readSelf,
    logUnreadable: (issuer) => {
      getImpdLogger('api').error(
        'trusted issuer {issuer} is not a host with keys, so it is left out',
        { issuer },
      );
    },
  });

  return {
    trust,
    openTickets: (host: TicketHost): MoveTickets => {
      const tickets = createMoveTickets({
        ...host,
        tables,
        transact: core.transact,
        readTrusted: trust.readTrusted,
        readTrustEnd: trust.readTrustEnd,
        log: buildMoveLog(),
      });

      opened.attach(tickets);

      return tickets;
    },
    part: {
      ...createMoves({ ...core.moves, trust }),

      // a loop first runs one interval after the start
      open: async (): Promise<undefined> => {
        await opened.read().run();
      },
      loops: [{ name: 'moves', everyMs: TICKETS_EVERY_MS, run: () => opened.read().run() }],
    },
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
