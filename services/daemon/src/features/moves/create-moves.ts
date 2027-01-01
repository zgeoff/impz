import { readHostKeyThumbprint } from '@impz/api';
import type { TrustedHost } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ApiPart, Handlers, HttpRoute, RequestFacts } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createMoveCalls } from './create-move-calls';
import type { MoveCallDeps } from './create-move-calls';
import { PEER_CALL_PREFIX, PEER_READS } from './tickets/constants';
import type { PeerHandler } from './tickets/create-peer-handler';
import type { MoveTicket } from './tickets/types';
import type { TrustBundle } from './trust/create-trust-bundle';
import { parsePeerOrigin } from './trust/parse-peer-origin';
import type { HostSelf, TrustedIssuer } from './trust/types';

const TICKETS_EVERY_MS = 5000;

// how long a move waits for the other host before the warnings say so
const WAITS_AFTER_MS = 600_000;

const PEER_PATHS = [
  `${PEER_CALL_PREFIX}:step`,
  PEER_READS.index,
  `${PEER_READS.blobPrefix}:hex`,
] as const;

export interface MoveDeps extends MoveCallDeps {
  readonly trust: Pick<TrustBundle, 'listIssuers' | 'addIssuer' | 'removeIssuer'>;
  readonly readSelf: () => HostSelf;

  // whether a move may dial an address: one on the tailnet, or in the range that tests set
  readonly isPeerAddress: (address: string) => boolean;
  readonly answerPeer: PeerHandler;
}

export function createMoves(deps: MoveDeps) {
  // how many moves wait for the other host, as the loop found it
  let waiting = 0;

  const listTrusted = async () => {
    const issuers = await deps.trust.listIssuers();

    return Promise.all(issuers.map((issuer) => readTrustedHost(issuer)));
  };

  const readKey = async () => {
    const self = deps.readSelf();

    return { ...self, thumbprint: await readHostKeyThumbprint(self.key) };
  };

  const run = async (): Promise<void> => {
    waiting = await deps.queries.countWaiting(deps.clock.now() - WAITS_AFTER_MS);

    await deps.readTickets().run();
  };

  const readFields = async (ids: readonly ImpID[]) => {
    const open = await deps.queries.listOpenTickets(ids);

    return new Map(
      open.map((ticket) => [toTagged<ImpID>(ticket.row.impID), { move: pickMoveField(ticket) }]),
    );
  };

  const answerPeer = (request: Request, from: RequestFacts): Promise<Response> =>
    deps.answerPeer(request, from.peerAddress);

  const procedures: Handlers<'moves'> = {
    moves: createMoveCalls(deps),
    hosts: {
      readKey,
      checkTrust: async (input) => {
        const hosts = await listTrusted();

        return { trust: pickTrust(hosts, input) };
      },
      listTrusted,
      trust: async (input, call) => {
        call.recordDetail(`${input.name} ${input.key.kid}`);

        const url = input.url === undefined ? null : parsePeerOrigin(input.url, deps.isPeerAddress);

        if (isRefused(url)) {
          return url;
        }

        const added = await deps.trust.addIssuer(
          { name: input.name, key: input.key, url, isGrantsKept: input.isGrantsKept ?? false },
          call.by,
        );

        return isRefused(added) ? added : readTrustedHost(added);
      },
      untrust: async (input, call) => {
        call.recordDetail(input.name);

        const refused = await deps.trust.removeIssuer(input.name, call.by);

        return refused ?? {};
      },
    },
  };

  return {
    name: 'moves',
    procedures,
    claimCodes: ['MOVING', 'MOVED', 'ARRIVING'],
    impFields: {
      names: ['move'],
      read: (imps) => readFields(imps.map((imp) => imp.id)),
      readEvent: readFields,
    },
    hostSection: 'moves',
    readHostInfo: async () => {
      const key = await readKey();

      return { issuer: key.issuer, thumbprint: key.thumbprint };
    },
    listWarnings: () =>
      waiting === 0
        ? []
        : [
            {
              code: 'MOVE_WAITS',
              message: `${String(waiting)} move(s) wait for another host to answer: moves.list names them. Bring that host back, or trust it again`,
            },
          ],
    routes: PEER_PATHS.map((path): HttpRoute => ({
      path,
      on: ['api'],
      answersWithin: { hours: 24 },
      handle: answerPeer,
    })),
    afterImps: (): Promise<void> => deps.readTickets().recover(),

    // a loop first runs one interval after the start
    open: async (): Promise<undefined> => {
      await run();
    },
    loops: [{ name: 'moves', everyMs: TICKETS_EVERY_MS, run }],
  } as const satisfies ApiPart & {
    readonly afterImps: () => Promise<void>;
    readonly open: () => Promise<undefined>;
    readonly loops: readonly object[];
  };
}

async function readTrustedHost(issuer: TrustedIssuer): Promise<TrustedHost> {
  const thumbprints = await Promise.all(issuer.keys.map((key) => readHostKeyThumbprint(key)));

  return { ...issuer, thumbprints };
}

function pickMoveField(ticket: MoveTicket): 'sending' | 'moved' | 'receiving' {
  return match(ticket.row.phase)
    .returnType<'sending' | 'moved' | 'receiving'>()
    .with('preparing', 'offered', 'aborted', () => 'sending')
    .with('moved', 'removing', 'removed', () => 'moved')
    .with('fetching', 'asking', 'dropping', 'here', 'done', 'dropped', () => 'receiving')
    .exhaustive();
}

// `other-key` when the issuer is trusted here, but under a key whose thumbprint differs
function pickTrust(
  hosts: readonly TrustedHost[],
  asked: Readonly<{ issuer: string; thumbprint: string }>,
): 'trusted' | 'unknown' | 'other-key' {
  const known = hosts.find((host) => host.issuer === asked.issuer);

  if (known === undefined) {
    return 'unknown';
  }

  return known.thumbprints.includes(asked.thumbprint) ? 'trusted' : 'other-key';
}
