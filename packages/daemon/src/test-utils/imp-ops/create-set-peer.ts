import { createPeerRepository } from '../../imp-ops/artifact-sets/create-peer-repository';
import type { PeerTarget } from '../../imp-ops/artifact-sets/create-peer-repository';
import type { SetReads } from '../../imp-ops/artifact-sets/create-set-reads';
import { createSetReads } from '../../imp-ops/artifact-sets/create-set-reads';
import { buildPeerRanges } from '../../imp-ops/moves/build-peer-ranges';
import { buildTicketHeader } from '../../imp-ops/moves/build-ticket-header';
import { createSetReader } from '../../imp-ops/moves/create-set-reader';
import { readPeerResponse } from '../../imp-ops/moves/read-peer-response';
import { signPeerRequest } from '../../imp-ops/moves/sign-peer-request';
import type { SetReader } from '../../imp-ops/moves/types';
import { writeMoveSend } from '../../platform/db/read-move-send';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import type { StartTimer } from '../../platform/process/start-timer';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { createMovePeerHandler } from '../../surface/moves/create-move-peer-handler';
import { runSql } from '../platform/run-sql';
import { readPartDigest } from '../vm/read-part-digest';
import { buildMockMoveSendRow } from './build-mock-move-send-row';
import { buildTrustedRecord, createStubPeerHost } from './create-stub-peer-host';
import { createTestArtifactSets } from './create-test-artifact-sets';

export const SET_PEER_URL = 'http://100.64.0.2:7070';
export const SET_PEER_ADDRESS = '100.64.0.1';

interface SetPeerOptions {
  // the folder that holds both hosts' data directories, such as a real disk for a large set
  readonly parentDir?: string;

  // what the routes serve, in place of this host's own sets
  readonly reads?: SetReads;

  // changes the answer on its way from the source to the target, as a path that cannot be trusted
  readonly rewriteAnswer?: (answer: Response, request: Request) => Response;

  // Gives the two hosts keys that follow from these names, so two processes that each call this
  // trust each other. The target then reads over HTTP, as a host does, and its handler stays the
  // source's to serve.
  readonly processes?: Readonly<{ sender: string; receiver: string }>;

  // the sender's URL, which a signed read names, in place of a tailnet address
  readonly url?: string;

  // the timer for the idle limit of a read
  readonly startPeerDeadline?: StartTimer;

  // stands in for the sender's own record of who may read a ticket's set
  readonly readSetReader?: (
    ticket: OpaqueToken,
    receiverIssuer: string,
  ) => Promise<SetReader | null>;
}

interface RequestOptions {
  readonly ticket?: string;
  readonly by?: Awaited<ReturnType<typeof createStubPeerHost>>;
  readonly atMs?: number;
}

// Two hosts of one move: the source holds the artifacts and answers the signed reads of its sets,
// and the target reads them through `createPeerRepository`, with each request going straight to the
// source's handler. Both keep the clock of the source's artifact stack.
export async function createSetPeer(options: Readonly<SetPeerOptions> = {}) {
  const peerUrl = options.url ?? SET_PEER_URL;
  const trustedBySender: Parameters<typeof createStubPeerHost>[0] = [];
  const trustedByReceiver: Parameters<typeof createStubPeerHost>[0] = [];
  const hostOptions = options.parentDir === undefined ? {} : { parentDir: options.parentDir };

  const source = await createTestArtifactSets(hostOptions);

  const now = source.clock.now;

  const senderHost = await createStubPeerHost(trustedBySender, now, options.processes?.sender);

  const receiverHost = await createStubPeerHost(
    trustedByReceiver,
    now,
    options.processes?.receiver,
  );

  const stranger = await createStubPeerHost([], now);
  const outsider = await createStubPeerHost([], now);

  trustedBySender.push(
    buildTrustedRecord(receiverHost, 'receiver'),
    buildTrustedRecord(stranger, 'stranger'),
  );

  trustedByReceiver.push(buildTrustedRecord(senderHost, 'sender'));

  const handler = createMovePeerHandler({
    calls: {
      ranges: buildPeerRanges(null),
      requireTicket: () => Promise.reject(new Error('a read of a set checks no receive ticket')),
      readPeerUrl: () => Promise.resolve(peerUrl),
      claimNonce: (issuer, nonce, createdAtMs) =>
        writePeerNonce(source.db, { issuer, nonce, createdAtMs }, now),
      readDeadline: () => Promise.reject(new Error('a read of a set has no receive deadline')),
      offer: () => Promise.reject(new Error('unused')),
      receive: () => Promise.reject(new Error('unused')),
      commit: () => Promise.reject(new Error('unused')),
      abort: () => Promise.reject(new Error('unused')),
    },
    sets: {
      readSetReader: (ticket) =>
        options.readSetReader === undefined
          ? createSetReader(source.db)(ticket)
          : options.readSetReader(ticket, receiverHost.issuer),
      reads: options.reads ?? createSetReads({ db: source.db, storage: source.storage }),
    },
    audit: { record: () => {} },
    signer: senderHost.signer,
    now,
  });

  const respond = (request: Request, address: string | null = SET_PEER_ADDRESS) =>
    handler.respond(request, address);

  const connectPeer = (peer: PeerTarget) =>
    createPeerRepository(
      {
        signer: receiverHost.signer,
        ...(options.processes === undefined && {
          fetch: async (request: Request) => {
            const answer = await respond(request);

            return options.rewriteAnswer?.(answer, request) ?? answer;
          },
        }),
        ...(options.startPeerDeadline !== undefined && {
          startPeerDeadline: options.startPeerDeadline,
        }),
      },
      peer,
    );

  const target = await createTestArtifactSets({ ...hostOptions, connectPeer });

  const readTarget = (ticket: string): PeerTarget => ({
    url: peerUrl,
    issuer: senderHost.issuer,
    ticket,
  });

  const openSend = (ticket: string, issuer: string = receiverHost.issuer) =>
    writeMoveSend(
      source.db,
      buildMockMoveSendRow({ ticket, peer_issuer: issuer, created_at: now() }),
    );

  const ticket = 't1.secret';

  return {
    source,
    target,
    ticket,

    // publishes a sleep as the set `move/t1` and opens the send that lets the receiver read it
    publishSleep: async () => {
      const sleep = await source.createSleep('imp-a', {
        vmstate: 'the vm state',
        mem: 'the memory',
      });

      const descriptor = await source.sets.publishSet({
        name: 'move/t1',
        repository: 'peer',
        artifactIds: [sleep.id],
        holder: 'set:move/t1',
        annotations: {},
      });

      await openSend(ticket);

      const memDigest = await readPartDigest(source.db, sleep.id, 'mem');

      return { sleep, descriptor, memHex: memDigest.slice('sha256:'.length) };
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

    // reads an answer as the receiver does, which also proves that the sender signed it
    readAnswer: (request: Request, answer: Response) =>
      readPeerResponse(
        { readIssuer: receiverHost.signer.readIssuer },
        {
          path: new URL(request.url).pathname,
          issuer: senderHost.issuer,
          request: { method: 'GET', targetUri: request.url, headers: request.headers },
          response: answer,
        },
      ),

    senderHost,
    receiverHost,

    // trusted by the sender, but no send names it
    stranger,

    // trusted by no one
    outsider,
    respond,
    connectPeer,
    readTarget,

    // the sender's open send that holds the ticket, for the receiver's issuer
    openSend,

    // a GET of a route, signed by a host as the receiver would
    buildRequest: (path: string, init: Readonly<RequestOptions> = {}): Request => {
      const url = `${peerUrl}${path}`;
      const by = init.by ?? receiverHost;

      const headers = signPeerRequest(
        { issuer: by.issuer, sign: by.signer.sign, now: () => init.atMs ?? now() },
        {
          method: 'GET',
          url,
          headers: init.ticket === undefined ? {} : buildTicketHeader(init.ticket),
        },
      );

      return new Request(url, { method: 'GET', headers });
    },
  };
}
