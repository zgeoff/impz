import type { WarmHost } from '@impz/api';
import type { ReconcilerDefinition } from '@impz/durable';
import type { MoveClaims } from '../../features/moves/move-claims';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import { buildPeerRanges } from './build-peer-ranges';
import { createMoveTicketExpirer } from './create-move-ticket-expirer';
import { createSendTicketExpirer } from './create-send-ticket-expirer';
import { createSendTickets } from './create-send-tickets';
import type { SendCalls, SendTickets, SendTicketsDeps } from './create-send-tickets';
import { createMoveReceiver } from './move-receiver';
import type { MoveReceiver, MoveReceiverDeps } from './move-receiver';
import { createMoveSender } from './move-sender';
import type { MoveSender } from './move-sender';
import type { PeerSigner } from './peer-signer';
import { readWarmHost } from './read-warm-host';
import { requireHostUrl } from './require-host-url';

export type MoveService = MoveSender &
  Pick<MoveReceiver, 'peerCalls'> & {
    readonly recover: () => Promise<void>;
    readonly readFacts: () => WarmHost;

    // the bare origin of a host URL that is a credential-free literal tailnet address; refuses any other
    readonly requirePeerUrl: (url: string) => string;

    // opens the sender's record of a move that the receiver's ticket names
    readonly recordSendTicket: SendTickets['record'];
    readonly recordSendTicketHash: SendTickets['recordHash'];

    // the receiver's signed calls on that record
    readonly sendCalls: SendCalls;
    readonly sendExpirer: ReconcilerDefinition<ImpTransaction>;
    readonly ticketExpirer: ReconcilerDefinition<ImpTransaction>;
  };

export interface MoveServiceDeps {
  readonly claims: MoveClaims;
  readonly config: Pick<
    ImpOpsConfig,
    'apiPort' | 'moves' | 'dataDir' | 'subnet' | 'brokerPort' | 'dns' | 'guestNetns' | 'jailerBin'
  >;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: MoveReceiverDeps['storage'] & Pick<StorageBackend, 'kind'>;
  readonly diskBudget: MoveReceiverDeps['diskBudget'];
  readonly imps: MoveReceiverDeps['imps'] & SendTicketsDeps['imps'];
  readonly signer: PeerSigner;
  readonly readIdentity: () => HostIdentity;
  readonly readTailnetIp: () => Promise<string | null>;
  readonly releaseName: () => Promise<void>;
  readonly readWarmHost?: () => WarmHost;
  readonly onSetOpened?: (ticketId: string) => void;
  readonly now: () => number;
}

export function createMoveService(deps: MoveServiceDeps): MoveService {
  const ranges = buildPeerRanges(deps.config.moves.testCidr);

  if (ranges.testCidr !== null) {
    getImpdLogger('move').warning(
      'IMP_E2E=1 and IMP_MOVE_TEST_CIDR open moves to {testCidr}, off the tailnet',
      { testCidr: ranges.testCidr },
    );
  }

  const readPeerUrl = async (): Promise<string> => {
    if (deps.config.moves.peerUrl !== null) {
      return deps.config.moves.peerUrl;
    }

    const ip = await deps.readTailnetIp();

    if (ip === null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message:
          'this host is not on the tailnet, and IMP_PEER_URL is unset: it cannot receive moves',
      });
    }

    return `http://${ip}:${String(deps.config.apiPort)}`;
  };

  const readWarm =
    deps.readWarmHost ?? (() => readWarmHost(deps.config, deps.readIdentity(), deps.storage.kind));

  const tickets = createSendTickets({
    claims: deps.claims,
    db: deps.db,
    signer: deps.signer,
    imps: deps.imps,
    releaseName: deps.releaseName,
    now: deps.now,
  });

  const sender = createMoveSender({ db: deps.db, tickets, claims: deps.claims });

  const receiver = createMoveReceiver({
    claims: deps.claims,
    config: deps.config,
    db: deps.db,
    dataDir: deps.dataDir,
    storage: deps.storage,
    diskBudget: deps.diskBudget,
    imps: deps.imps,
    ranges,
    signer: deps.signer,
    readWarmHost: readWarm,
    readPeerUrl,
    ...(deps.onSetOpened !== undefined && { onSetOpened: deps.onSetOpened }),
    now: deps.now,
  });

  const recovery = { finished: Promise.resolve() };

  const recover = async () => {
    await sender.recover();
    await Promise.all([receiver.recover(), tickets.recover(), sender.waitForRecovery()]);
  };

  return {
    ...sender,
    peerCalls: receiver.peerCalls,
    readFacts: readWarm,
    requirePeerUrl: (url) => requireHostUrl(ranges, url),
    recordSendTicket: tickets.record,
    recordSendTicketHash: tickets.recordHash,
    sendCalls: tickets.calls,
    sendExpirer: createSendTicketExpirer(tickets),
    ticketExpirer: createMoveTicketExpirer({ db: deps.db, now: deps.now }),
    recover: () => {
      recovery.finished = recover();

      return recovery.finished;
    },
    waitForRecovery: () => recovery.finished,
  };
}
