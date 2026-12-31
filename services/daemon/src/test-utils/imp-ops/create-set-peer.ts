import type { GrantFilter } from '@impz/api';
import { pick } from '@zgeoff/std';
import { checkStoredClaim } from '../../core/claims/check-stored-claim';
import { ImpClaimError } from '../../core/claims/imp-claim-error';
import { openTableCore } from '../../core/tables/open-table-core';
import type { HostCheck } from '../../core/write-imp/ask';
import { buildTicketHeader } from '../../features/moves/peers/build-ticket-header';
import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import { readPeerResponse } from '../../features/moves/peers/read-peer-response';
import { signPeerRequest } from '../../features/moves/peers/sign-peer-request';
import { createPeerRepository } from '../../features/moves/sets/create-peer-repository';
import type { PeerCall, PeerTarget } from '../../features/moves/sets/create-peer-repository';
import type { SetReads } from '../../features/moves/sets/create-set-reads';
import { createSetReads } from '../../features/moves/sets/create-set-reads';
import { createTrustBundle } from '../../features/moves/trust/create-trust-bundle';
import type { HostSelf } from '../../features/moves/trust/types';
import { buildPeerRanges } from '../../host-net/net/build-peer-ranges';
import { createSendTickets } from '../../imp-ops/moves/create-send-tickets';
import type { SetReader } from '../../imp-ops/moves/types';
import { PART_COLUMNS } from '../../impd/generated-parts/part-columns';
import { createImp, readImpById, removeImpRow } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readTrustedIssuer } from '../../platform/db/read-trusted-issuer';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import type { StartTimer } from '../../platform/process/start-timer';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import type { AuditedCall } from '../../services/access/audit/api-audit';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { createMovePeerHandler } from '../../surface/moves/create-move-peer-handler';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { runSql } from '../platform/run-sql';
import { updateImpMove } from '../platform/seed-move-claim';
import { createTestGrantCopies } from '../secrets/create-test-grant-copies';
import { readPartDigest } from '../vm/read-part-digest';
import { buildMoveAnnotations } from './build-move-annotations';
import { createStubPeerHost } from './create-stub-peer-host';
import { createTestArtifactSets } from './create-test-artifact-sets';
import { createTestMoveClaims } from './create-test-move-claims';
import { createTestMoveFileHolds } from './create-test-move-file-holds';

const SET_PEER_URL = 'http://100.64.0.2:7070';
const SET_PEER_ADDRESS = '100.64.0.1';

interface SetPeerOptions {
  // what the routes serve, in place of this host's own sets
  readonly reads?: SetReads;

  // changes the answer on its way from the source to the target, as a path that cannot be trusted
  readonly rewriteAnswer?: (answer: Response, request: Request) => Response;

  // the timer for the idle limit of a read
  readonly startPeerDeadline?: StartTimer;

  // stands in for the sender's own record of who may read a ticket's set
  readonly readSetReader?: (
    ticket: OpaqueToken,
    receiverIssuer: string,
  ) => Promise<SetReader | null>;

  // the tailnet name release that an accept runs
  readonly releaseName?: (impId: string) => Promise<void>;

  // runs after each clock read of the sender's tickets, with the number of reads so far, so a test
  // can move the clock between two reads of one call
  readonly afterTicketClockRead?: (reads: number) => void;

  // the project of the source's imp, none by default
  readonly project?: string;
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST';
  readonly ticket?: string;
  readonly by?: Awaited<ReturnType<typeof createStubPeerHost>>;
  readonly atMs?: number;
}

// Two hosts of one move: the source holds the artifacts and answers the signed reads of its sets,
// and the target reads them through `createPeerRepository`, with each request going straight to the
// source's handler. Both keep the clock of the source's artifact stack.
export async function createSetPeer(options: Readonly<SetPeerOptions> = {}) {
  const source = await createTestArtifactSets();

  const now = source.clock.now;

  const senderHost = await createStubPeerHost([], now);
  const receiverHost = await createStubPeerHost([], now);
  const stranger = await createStubPeerHost([], now);
  const outsider = await createStubPeerHost([], now);
  const trust = await createPeerTrust(source.db, senderHost);

  const signer = { ...senderHost.signer, readIssuer: makeReadIssuer(source.db) };

  await trust.addIssuer(
    { name: 'receiver', key: receiverHost.key, url: null, isGrantsKept: false },
    allowCaller,
  );

  await trust.addIssuer(
    { name: 'stranger', key: stranger.key, url: null, isGrantsKept: false },
    allowCaller,
  );

  const impId = '0199a000-0000-7000-8000-000000000039';
  let ticketClockReads = 0;

  // The sender's imps boundary: removing an imp drops its row, as the removal of a real one does.
  const tickets = createSendTickets({
    claims: await createTestMoveClaims(source.db),
    fileHolds: createTestMoveFileHolds(source.db),
    grants: await createTestGrantCopies(source.db),
    db: source.db,
    signer,
    imps: {
      destroyImp: async (target, removal) => {
        if (target.kind === 'resolved') {
          await withImpTransaction(source.db, async (trx, at) => {
            const imp = await readImpById(trx, target.imp.id);

            if (imp === undefined) {
              return;
            }

            const refusal = checkStoredClaim(imp.claim, removal?.token, 'remove');

            if (refusal !== null) {
              throw new ImpClaimError(refusal);
            }

            await removeImpRow(trx, imp.id, at);
          });
        }
      },
    },
    releaseName: options.releaseName ?? (() => Promise.resolve()),
    now: () => {
      const read = now();

      ticketClockReads += 1;
      options.afterTicketClockRead?.(ticketClockReads);

      return read;
    },
  });

  const audits: { call: AuditedCall; failure: unknown }[] = [];

  const handler = createMovePeerHandler({
    calls: {
      ranges: buildPeerRanges(null),
      readPeerUrl: () => Promise.resolve(SET_PEER_URL),
      claimNonce: (issuer, nonce, createdAtMs) =>
        writePeerNonce(source.db, { issuer, nonce, createdAtMs }, now),
      open: () => Promise.reject(new Error('unused')),
    },
    sends: tickets.calls,
    sets: {
      readSetReader: (ticket) =>
        options.readSetReader === undefined
          ? tickets.calls.readSetReader(ticket)
          : options.readSetReader(ticket, receiverHost.issuer),
      recordRead: tickets.calls.recordRead,
      reads: options.reads ?? createSetReads({ db: source.db, storage: source.storage }),
    },
    audit: {
      record: (call, failure) => {
        audits.push({ call, failure });
      },
    },
    signer,
    readTrustEnd: trust.readTrustEnd,
    now,
  });

  const respond = (request: Request, address: string | null = SET_PEER_ADDRESS) =>
    handler.respond(request, address);

  const connectPeer = (peer: PeerTarget) =>
    createPeerRepository(
      {
        signer: receiverSigner,
        readTrustEnd: receiverTrust.readTrustEnd,
        fetch: async (request: Request) => {
          const answer = await respond(request);

          return options.rewriteAnswer?.(answer, request) ?? answer;
        },
        ...(options.startPeerDeadline !== undefined && {
          startPeerDeadline: options.startPeerDeadline,
        }),
      },
      peer,
    );

  // the calls that the receiver would make, by ticket ID
  const heldCalls = new Map<string, PeerCall>();

  const target = await createTestArtifactSets({
    connectPeer,
    readPeerCall: (ticketId) => {
      const held = heldCalls.get(ticketId);

      return held === undefined
        ? Promise.reject(new Error(`the receiver holds no ticket ${ticketId}`))
        : Promise.resolve(held);
    },
  });

  const receiverTrust = await createPeerTrust(target.db, receiverHost);

  const receiverSigner = { ...receiverHost.signer, readIssuer: makeReadIssuer(target.db) };

  await receiverTrust.addIssuer(
    { name: 'sender', key: senderHost.key, url: SET_PEER_URL, isGrantsKept: false },
    allowCaller,
  );

  // the repository of a fetch that reads the set of this ticket, which the receiver then holds
  const readTarget = (text: string) => {
    const [ticketId = ''] = text.split('.');

    heldCalls.set(ticketId, { url: SET_PEER_URL, issuer: senderHost.issuer, ticket: text });

    return { url: SET_PEER_URL, issuer: senderHost.issuer, ticketId };
  };

  // marks the source's imp as sending, publishes an empty set for the ticket when no test has
  // published one, and records the ticket that lets the receiver read the set
  const openSend = async (ticket: string, issuer: string = receiverHost.issuer) => {
    const [first] = ticket.split('.');
    const setName = `move/${first ?? ''}`;

    const imps = await source.db.selectFrom('imps').select('id').execute();

    if (imps.length === 0) {
      await createImp(
        source.db,
        buildMockNewImp({ id: impId, name: 'imp-a', project: options.project ?? null }),
      );
    }

    if ((await tickets.readImpTicket(impId)) === undefined) {
      await updateImpMove(source.db, impId, 'sending');
    }

    const sets = await source.db
      .selectFrom('set_indexes')
      .select('name')
      .where('name', '=', setName)
      .execute();

    if (sets.length === 0) {
      await source.sets.publishSet({
        name: setName,
        repository: 'peer',
        artifactIds: [],
        holder: `set:${setName}`,
        annotations: {},
      });
    }

    await tickets.record({ operationId: 'seed', impId, peerIssuer: issuer, ticket });
  };

  const ticket = 't1.secret';

  // a request of a route, signed by a host as the receiver would
  const buildRequest = (path: string, init: Readonly<RequestOptions> = {}): Request => {
    const url = `${SET_PEER_URL}${path}`;
    const by = init.by ?? receiverHost;

    const headers = signPeerRequest(
      { issuer: by.issuer, sign: by.signer.sign, now: () => init.atMs ?? now() },
      {
        method: init.method ?? 'GET',
        url,
        headers: init.ticket === undefined ? {} : buildTicketHeader(init.ticket),
      },
    );

    return new Request(url, { method: init.method ?? 'GET', headers });
  };

  // reads an answer as the receiver does, which also proves that the sender signed it
  const readAnswer = (request: Request, answer: Response) =>
    readPeerResponse(
      { readIssuer: receiverSigner.readIssuer },
      {
        path: new URL(request.url).pathname,
        issuer: senderHost.issuer,
        request: { method: request.method, targetUri: request.url, headers: request.headers },
        response: answer,
      },
    );

  return {
    source,
    target,
    ticket,
    impId,
    tickets,

    // what the sender's handler wrote to the audit log
    audits,

    // how many times the sender's tickets have read the clock
    ticketClockReads: () => ticketClockReads,

    // publishes a sleep as the set `move/t1` and opens the send that lets the receiver read it
    publishSleep: async (
      grants?: Readonly<{
        filteredGrants: readonly { secret: string; filter: GrantFilter }[];

        // runs while the imp still takes a grant
        beforeClaim: () => Promise<void>;
      }>,
    ) => {
      await createImp(
        source.db,
        buildMockNewImp({ id: impId, name: 'imp-a', project: options.project ?? null }),
      );

      await grants?.beforeClaim();

      await updateImpMove(source.db, impId, 'sending');

      const sleep = await source.createSleep('imp-a', {
        vmstate: 'the vm state',
        mem: 'the memory',
      });

      const descriptor = await source.sets.publishSet({
        name: 'move/t1',
        repository: 'peer',
        artifactIds: [sleep.id],
        holder: 'set:move/t1',
        annotations: buildMoveAnnotations(impId, 'imp-a', grants?.filteredGrants),
      });

      await tickets.record({
        operationId: 'seed',
        impId,
        peerIssuer: receiverHost.issuer,
        ticket,
      });

      const memDigest = await readPartDigest(source.db, sleep.id, 'mem');

      return {
        sleep,
        descriptor,
        annotations: buildMoveAnnotations(impId, 'imp-a', grants?.filteredGrants),
        memHex: memDigest.slice('sha256:'.length),
      };
    },

    // a move-disk of the source's imp disk, held by the set's holder
    createMoveDisk: async () => {
      await source.seed.impDisk('imp-a', 'the disk of a stopped imp');

      const result = await source.artifacts.createArtifact({
        kind: 'move-disk',
        origin: { impId: 'imp-a' },
        source: { kind: 'imp-disk', impId: 'imp-a' },
        holder: 'set:move/t1',
      });

      return source.requireCreated(result);
    },

    countNonces: () => runSql(source.db, 'SELECT count(*) AS count FROM peer_nonces'),

    readAnswer,

    senderHost: { ...senderHost, signer },
    untrust: (name: string, by: HostCheck = allowCaller) => trust.removeIssuer(name, by),
    receiverHost: { ...receiverHost, signer: receiverSigner },
    untrustSender: () => receiverTrust.removeIssuer('sender', allowCaller),

    // trusted by the sender, but no send names it
    stranger,

    // trusted by no one
    outsider,
    respond,
    connectPeer,
    readTarget,

    // the same peer for a repository that is built directly, which reads the ticket as given
    buildPeerTarget: (text: string): PeerTarget => ({
      issuer: senderHost.issuer,
      resolve: () =>
        Promise.resolve({ url: SET_PEER_URL, issuer: senderHost.issuer, ticket: text }),
    }),

    // the sender's open send that holds the ticket, for the receiver's issuer
    openSend,

    buildRequest,

    // the receiver reads the whole set from the sender, as a fetch of a move does
    readSet: () =>
      target.sets.fetchSet({
        name: 'move/t1',
        repository: { kind: 'peer', ...readTarget(ticket) },
        holder: 'set:move/t1',
        tags: 'drop',
      }),

    // a signed POST of one of the receiver's calls on the ticket, with the status of the answer and
    // its body once the signature has been checked
    post: async (call: string, init: Readonly<RequestOptions> = {}) => {
      const request = buildRequest(`/move/send/${call}`, { method: 'POST', ticket, ...init });

      const answer = await respond(request);
      const read = await readAnswer(request, answer);
      const body: unknown = await read.json();

      return { status: read.status, body };
    },
  };
}

// the trusted hosts of one side, on the part of impd's table core that they need
async function createPeerTrust(db: ImpDatabase, self: HostSelf) {
  const core = await openTableCore(db, {
    requireLiveCredential,
    columns: pick(PART_COLUMNS, ['trusted_issuers']),
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  return createTrustBundle({
    openTables: core.openTables,
    transact: core.transact,
    readSelf: () => self,
    logUnreadable: () => {},
  });
}

function makeReadIssuer(db: ImpDatabase): PeerSigner['readIssuer'] {
  return (issuer, queries = db) => readTrustedIssuer(queries, issuer);
}

function allowCaller(): Promise<null> {
  return Promise.resolve(null);
}
