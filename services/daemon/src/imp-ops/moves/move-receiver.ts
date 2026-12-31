import type { MoveOpen, MoveOpenReply, WarmHost } from '@impz/api';
import type { MoveClaims } from '../../features/moves/move-claims';
import { MOVE_TICKET_PREFIX } from '../../features/moves/peers/build-ticket-header';
import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import { removeStagedImp } from '../../features/moves/remove-staged-imp';
import type { PeerRanges } from '../../host-net/net/build-peer-ranges';
import type { Imps } from '../../imps/imps/imp-service';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import { readOpenRemovals } from '../../platform/db/read-open-removals';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import type { PeerNonceOutcome } from '../../platform/db/write-peer-nonce';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import { openSetMove } from './open-set-move';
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

    // A staged imp stays while the ticket that its claim names is left. One whose ticket is gone is
    // removed: the move-receive operation owns each ticket and the imp it names.
    recover: async () => {
      const imps = await listImps(deps.db);

      // a build with no moves feature has no table of receive tickets, and no imp that arrives
      if (!imps.some((imp) => toMoveClaim(imp.claim)?.phase === 'arriving')) {
        return;
      }

      const left = await listMoveTickets(deps.db);
      const removals = await readOpenRemovals(deps.db);

      const removing = new Set(removals.map((work) => work.targetId));

      const received = await deps.db.selectFrom('receive_tickets').select('id').execute();

      const ticketIds = new Set([...left, ...received].map((row) => row.id));

      for (const imp of imps) {
        const move = toMoveClaim(imp.claim);

        if (move?.phase === 'arriving' && !ticketIds.has(move.identity) && !removing.has(imp.id)) {
          // a failure is logged, and the next start's sweep removes the imp again
          await Promise.allSettled([removeStagedImp(deps, imp, move.identity)]);
        }
      }
    },
  };
}
