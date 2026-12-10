import type { WarmHost } from '@impz/api';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpOpsConfig } from '../imp-ops-config';
import { buildPeerRanges } from './build-peer-ranges';
import { createMoveTicketExpirer } from './create-move-ticket-expirer';
import { createSendTicketExpirer } from './create-send-ticket-expirer';
import { createSendTickets } from './create-send-tickets';
import type { SendCalls, SendTickets } from './create-send-tickets';
import { createMoveReceiver } from './move-receiver';
import type { MoveReceiver, MoveReceiverDeps } from './move-receiver';
import { createMoveSender } from './move-sender';
import type { MoveSender, MoveSenderDeps } from './move-sender';
import { readWarmHost } from './read-warm-host';
import { requireHostUrl } from './require-host-url';

export type MoveService = MoveSender &
  Pick<MoveReceiver, 'issueTicket' | 'reissueTicket' | 'peerCalls' | 'failIssuerSessions'> & {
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

type SharedKeys = 'storage' | 'imps' | 'grants' | 'egress' | 'readWarmHost';

export interface MoveServiceDeps
  extends
    Omit<MoveSenderDeps, 'ranges' | 'tickets' | SharedKeys>,
    Omit<MoveReceiverDeps, 'ranges' | 'readPeerUrl' | SharedKeys> {
  readonly config: Pick<
    ImpOpsConfig,
    'apiPort' | 'moves' | 'dataDir' | 'subnet' | 'brokerPort' | 'dns' | 'guestNetns' | 'jailerBin'
  >;
  readonly storage: MoveSenderDeps['storage'] & MoveReceiverDeps['storage'];
  readonly imps: MoveSenderDeps['imps'] & MoveReceiverDeps['imps'];

  readonly grants: MoveSenderDeps['grants'] & MoveReceiverDeps['grants'];
  readonly egress: MoveSenderDeps['egress'] & MoveReceiverDeps['egress'];
  readonly readTailnetIp: () => Promise<string | null>;

  readonly readWarmHost?: () => WarmHost;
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
    db: deps.db,
    signer: deps.signer,
    imps: deps.imps,
    releaseName: deps.releaseName,
    now: deps.now,
  });

  const sender = createMoveSender({ ...deps, tickets, ranges, readWarmHost: readWarm });
  const receiver = createMoveReceiver({ ...deps, ranges, readPeerUrl, readWarmHost: readWarm });

  return {
    ...sender,
    issueTicket: receiver.issueTicket,
    reissueTicket: receiver.reissueTicket,
    peerCalls: receiver.peerCalls,
    failIssuerSessions: receiver.failIssuerSessions,
    readFacts: readWarm,
    requirePeerUrl: (url) => requireHostUrl(ranges, url),
    recordSendTicket: tickets.record,
    recordSendTicketHash: tickets.recordHash,
    sendCalls: tickets.calls,
    sendExpirer: createSendTicketExpirer(tickets),
    ticketExpirer: createMoveTicketExpirer({ db: deps.db, now: deps.now }),
    recover: async () => {
      await receiver.recover();
      await tickets.recover();
      await sender.recover();
    },
  };
}
