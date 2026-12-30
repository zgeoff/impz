import type { MoveOpen, MoveOpenReply, WarmHost } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import type { MoveClaims } from '../../features/moves/move-claims';
import {
  MOVE_RECEIVE_KIND,
  MoveReceiveParamsSchema,
} from '../../features/moves/move-receive-progress';
import { removeStagedImp } from '../../features/moves/remove-staged-imp';
import type { Imps } from '../../imps/imps/imp-service';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import { readOpenRemovals } from '../../platform/db/read-open-removals';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import type { PeerNonceOutcome } from '../../platform/db/write-peer-nonce';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import type { PeerRanges } from './build-peer-ranges';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';
import { openSetMove } from './open-set-move';
import type { PeerSigner } from './peer-signer';
import type { PeerCaller } from './types';

export interface MovePeerCalls {
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;

  // this host's own URL for peers, which a signed request names
  readonly readPeerUrl: () => Promise<string>;

  // writes the nonce of a request whose age is checked by the clock of the same transaction
  readonly claimNonce: (
    issuer: string,
    nonce: string,
    createdAtMs: number,
  ) => Promise<PeerNonceOutcome>;

  // mints a set ticket for the caller, with the request's nonce, in one transaction
  readonly open: (
    caller: PeerCaller,
    claim: Readonly<{ nonce: string; createdAtMs: number }>,
    input: MoveOpen,
  ) => Promise<MoveOpenReply>;
}

export interface MoveReceiver {
  readonly peerCalls: MovePeerCalls;
  readonly recover: () => Promise<void>;
}

export interface MoveReceiverDeps {
  readonly claims: Pick<MoveClaims, 'buildToken'>;
  readonly config: Pick<ImpOpsConfig, 'guestNetns' | 'jailerBin' | 'moves'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<StorageBackend, 'streams'>;
  readonly diskBudget: Pick<DiskBudget, 'checkRoom'>;
  readonly imps: Pick<Imps, 'destroyImpId' | 'requireFreeName'>;
  readonly ranges: PeerRanges;
  readonly signer: PeerSigner;
  readonly readWarmHost: () => WarmHost;
  readonly readPeerUrl: () => Promise<string>;

  // told of each set ticket the moment it is minted, so its operation starts without a wait
  readonly onSetOpened?: (ticketId: string) => void;
  readonly now: () => number;
}

export function createMoveReceiver(deps: MoveReceiverDeps): MoveReceiver {
  return {
    peerCalls: {
      ranges: deps.ranges,
      readPeerUrl: deps.readPeerUrl,
      claimNonce: (issuer, nonce, createdAtMs) =>
        writePeerNonce(deps.db, { issuer, nonce, createdAtMs }, deps.now),
      open: async (caller, claim, input) => {
        const reply = await openSetMove(
          {
            db: deps.db,
            imps: deps.imps,
            diskBudget: deps.diskBudget,
            signer: deps.signer,
            isEnabled: deps.config.moves.sets,
            dataDir: deps.dataDir,
            readWarmHost: deps.readWarmHost,
            isMemoryReceivable: deps.config.guestNetns !== null && deps.config.jailerBin !== null,
            isStreamReceivable: deps.storage.streams !== undefined,
            now: deps.now,
          },
          { caller, claim, input },
        );

        const minted = parseOpaqueToken(MOVE_TICKET_PREFIX, reply.ticket);

        if (minted !== null) {
          deps.onSetOpened?.(minted.id);
        }

        return reply;
      },
    },

    // A staged imp is ticketed while the ticket that created it is left; one with no ticket
    // recorded is ticketed while any ticket names it. A staged imp with no ticket is removed: the
    // move-receive operation owns each ticket and the imp it names.
    recover: async () => {
      // A new receive has its ticket before it stages an imp. Take the candidates first so
      // a stage created during the sweep cannot be compared with older ownership reads.
      const imps = await listImps(deps.db);
      const left = await listMoveTickets(deps.db);
      const removals = await readOpenRemovals(deps.db);
      const open = await readOpenOperations(deps.db, { kind: MOVE_RECEIVE_KIND });

      const removing = new Set(removals.map((work) => work.targetId));
      const ticketIds = new Set(left.map((row) => row.id));
      const namedImpIds = new Set(left.map((row) => row.imp_id));

      for (const work of open) {
        const params = MoveReceiveParamsSchema.parse(work.params);

        ticketIds.add(params.ticketId);
      }

      for (const imp of imps) {
        const isTicketed =
          imp.moveTicketId === null ? namedImpIds.has(imp.id) : ticketIds.has(imp.moveTicketId);

        if (imp.moveState === 'receiving' && !isTicketed && !removing.has(imp.id)) {
          // a failure is logged, and the next start's sweep removes the imp again
          await Promise.allSettled([removeStagedImp(deps, imp, imp.moveTicketId)]);
        }
      }
    },
  };
}
