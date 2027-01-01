import { getErrorMessage } from '@impz/shared';
import * as dnsPacket from 'dns-packet';
import type { Answer } from 'dns-packet';
import type { SlotLease } from '../../core/drivers/network/slot-lease';
import type { GuestNetwork } from '../../core/life/leases/types';
import { createCountedLimit } from '../../platform/process/counted-limit';
import { createTokenBuckets } from '../../platform/process/create-token-buckets';
import type { BucketSpec } from '../../platform/process/create-token-buckets';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import { normalizeName } from './build-allow-rules';
import type { DnsForward } from './create-dns-forward';
import { createSourceDrain } from './create-source-drain';
import type { AddressAnswer } from './egress-sets';
import { EDE_PROHIBITED, RCODE, buildEmptyReply, buildLocalReply, readQuery } from './read-query';
import type { LocalAnswer } from './resolve-network-name';

export type QueryVerdict = 'admit' | 'answer' | 'screen' | 'refuse';

export interface ResolverDeps {
  readonly findLease: GuestNetwork['findLease'];

  readonly ipv6?: boolean;

  readonly resolveLocal: (
    slot: number,
    query: Readonly<{ name: string; type: string }>,
  ) => LocalAnswer | null;

  readonly checkName: (slot: number, name: string) => Promise<QueryVerdict | null>;

  readonly writeAnswers: (
    slot: number,
    names: readonly string[],
    answers: readonly AddressAnswer[],
  ) => Promise<void>;
  readonly forward: DnsForward;

  readonly isScreened: (address: string) => boolean;

  readonly maxTtlS: number;

  readonly readRate: (slot: number) => BucketSpec;
  readonly now: () => number;
}

interface QuerySource {
  readonly address: string;
  readonly port: number;
}

export type QueryHandler = (
  source: Readonly<QuerySource>,
  message: Uint8Array,
) => Promise<Uint8Array>;

export type LeaseQueryHandler = QueryHandler & {
  // drops the state the handler keeps for the lease, so none outlives it
  readonly forgetLease: (leaseId: string) => void;
};

export function createQueryHandler(deps: ResolverDeps): LeaseQueryHandler {
  // a bucket belongs to a lease, so a slot's next lease starts with a full one
  const tryTakeToken = createTokenBuckets(
    (lease: SlotLease) => deps.readRate(lease.slot),
    deps.now,
    (lease) => lease.leaseId,
  );

  const resolveQuery = async (
    source: Readonly<QuerySource>,
    message: Uint8Array,
  ): Promise<Uint8Array> => {
    const lease = deps.findLease({ outsideIp: source.address });

    if (lease === null) {
      return buildEmptyReply(message, RCODE.refused, EDE_PROHIBITED);
    }

    const slot = lease.slot;

    if (!tryTakeToken(lease)) {
      return buildEmptyReply(message, RCODE.refused);
    }

    const query = readQuery(message);

    if (query === null) {
      return buildEmptyReply(message, RCODE.refused);
    }

    const name = normalizeName(query.name);
    const local = deps.resolveLocal(slot, { name, type: query.type });

    if (local !== null) {
      return local.kind === 'nxdomain'
        ? buildEmptyReply(message, RCODE.nxDomain)
        : buildLocalReply(query, local.records);
    }

    const verdict = await deps.checkName(slot, name);

    if (verdict === null || verdict === 'refuse') {
      return buildEmptyReply(message, RCODE.refused, EDE_PROHIBITED);
    }

    if (query.type === 'AAAA' && deps.ipv6 !== true) {
      return buildEmptyReply(message, RCODE.noError);
    }

    try {
      const reply = await deps.forward(message);

      // The upstream took time, and the slot may have another lease by now, whose policy would
      // admit these addresses.
      if (deps.findLease({ outsideIp: source.address })?.leaseId !== lease.leaseId) {
        return buildEmptyReply(message, RCODE.servFail);
      }

      if (verdict === 'screen') {
        return removeScreened(reply, deps.isScreened);
      }

      if (verdict === 'answer' || (query.type !== 'A' && query.type !== 'AAAA')) {
        return reply;
      }

      return await writeAnswers(deps, { slot, name, type: query.type }, reply);
    } catch (error) {
      getImpdLogger('egress').warning('{name} for slot {slot}: {error}', {
        name,
        slot: String(slot),
        error: getErrorMessage(error),
      });

      return buildEmptyReply(message, RCODE.servFail);
    }
  };

  return Object.assign(resolveQuery, { forgetLease: tryTakeToken.forget });
}

// the firewall drops these addresses anyway, but a guest that never sees one
// tries the next address at once
function removeScreened(reply: Uint8Array, isScreened: (address: string) => boolean): Uint8Array {
  const packet = dnsPacket.decode(Buffer.from(reply));

  const removeAddresses = (records: readonly Answer[] | undefined): Answer[] | undefined =>
    records?.filter(
      (record) => !((record.type === 'A' || record.type === 'AAAA') && isScreened(record.data)),
    );

  return dnsPacket.encode({
    ...packet,
    answers: removeAddresses(packet.answers),
    authorities: removeAddresses(packet.authorities),
    additionals: removeAddresses(packet.additionals),
  });
}

interface AddressQuery {
  readonly slot: number;
  readonly name: string;
  readonly type: 'A' | 'AAAA';
}

async function writeAnswers(
  deps: ResolverDeps,
  query: AddressQuery,
  reply: Uint8Array,
): Promise<Uint8Array> {
  const packet = dnsPacket.decode(Buffer.from(reply));
  const records = packet.answers ?? [];
  const chain = readChain(query.name, records);

  const answers: AddressAnswer[] = records.flatMap((record) =>
    (record.type === 'A' || record.type === 'AAAA') &&
    record.type === query.type &&
    chain.includes(normalizeName(record.name))
      ? [{ address: record.data, ttlS: record.ttl ?? 0 }]
      : [],
  );

  await deps.writeAnswers(query.slot, chain, answers);

  return dnsPacket.encode({
    ...packet,
    answers: records.map((record) => toCappedTtl(record, deps.maxTtlS)),
  });
}

function readChain(name: string, records: readonly Answer[]): string[] {
  const chain = [name];

  for (;;) {
    const last = chain.at(-1);

    const next = records.find(
      (record) => record.type === 'CNAME' && normalizeName(record.name) === last,
    );

    if (next?.type !== 'CNAME') {
      return chain;
    }

    const target = normalizeName(next.data);

    if (chain.includes(target)) {
      return chain;
    }

    chain.push(target);
  }
}

function toCappedTtl(record: Answer, maxTtlS: number): Answer {
  return record.type === 'OPT' ? record : { ...record, ttl: Math.min(record.ttl ?? 0, maxTtlS) };
}

interface ResolverServerLimits {
  readonly maxOpenS: number;
  readonly maxPerSlot: number;
}

/* @internal */
export const DEFAULT_TCP_LIMITS: ResolverServerLimits = { maxOpenS: 10, maxPerSlot: 16 };

export interface ResolverServerOptions {
  readonly now: () => number;
  readonly limits?: ResolverServerLimits;

  readonly reportError?: (...args: readonly unknown[]) => void;

  readonly startTimer?: StartTimer;
}

const DRAIN_TIMEOUT_MS = 5000;

// ICMP back for a reply to a guest that went, or to a gateway with no route:
// Bun marks it `errqueue`
const ROUTINE_SOCKET_ERRORS = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

/* @internal */
export function createSocketErrorReport(now: () => number): (...args: readonly unknown[]) => void {
  const logRoutine = makeLimitedLog(now);
  const logOther = makeLimitedLog(now);

  return (...args) => {
    // Bun passes the error alone, not after the socket its types name
    const error = args.at(-1);
    const write = isRoutineSocketError(error) ? logRoutine : logOther;

    write(getErrorMessage(error));
  };
}

function isRoutineSocketError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const fields: { readonly errqueue?: unknown; readonly code?: unknown } = error;

  return fields.errqueue === true || ROUTINE_SOCKET_ERRORS.has(String(fields.code));
}

const SOCKET_ERROR_LOG_MS = 60_000;

function makeLimitedLog(now: () => number): (error: string) => void {
  const state: { loggedAt: number | null; held: number } = { loggedAt: null, held: 0 };

  return (error) => {
    const at = now();

    if (state.loggedAt !== null && at - state.loggedAt < SOCKET_ERROR_LOG_MS) {
      state.held += 1;

      return;
    }

    const held = state.held === 0 ? '' : ` (${String(state.held)} more since the last)`;

    getImpdLogger('egress').warning('resolver socket: {error}{held}', { error, held });

    state.loggedAt = at;
    state.held = 0;
  };
}

export interface ResolverServer {
  readonly port: number;
  readonly stop: () => void;

  // Refuses every query from the address, and returns once every query it sent before the call has
  // been read and answered or dropped.
  readonly drainSource: (address: string) => Promise<void>;
}

export async function startResolverServer(
  port: number,
  findLease: GuestNetwork['findLease'],
  handle: QueryHandler,
  options: Readonly<ResolverServerOptions>,
): Promise<ResolverServer> {
  const limits = options.limits ?? DEFAULT_TCP_LIMITS;
  const open = createCountedLimit(limits.maxPerSlot);
  const startTimer = options.startTimer ?? startRealTimer;

  // an unhandled error would end impd, so every socket error and failed
  // reply is logged, rate-limited, and the resolver carries on
  const reportError = options.reportError ?? createSocketErrorReport(options.now);

  // A source with no open lease, or whose drain runs, gets no query read. The host's own loopback
  // is no guest: a drain's marker comes from it.
  const isRefused = (source: Readonly<QuerySource>): boolean =>
    drain.isRetiring(source.address) ||
    (!isLoopback(source.address) && findLease({ outsideIp: source.address }) === null);

  const udp = await Bun.udpSocket({
    hostname: '0.0.0.0',
    port,
    socket: {
      data: (socket, data, remotePort, address) => {
        if (drain.settleMarker(data) || isRefused({ address, port: remotePort })) {
          return;
        }

        drain.trackWork(
          address,
          sendUdpReply(handle, { socket, data, remotePort, address }, { reportError, isRefused }),
        );
      },
      error: reportError,
    },
  });

  // The drain's own datagram and connection come over loopback, where the host's firewall lets
  // them through to the resolver's port.
  const drain = createSourceDrain(
    {
      sendDatagram: (text) => udp.send(text, udp.port, '127.0.0.1'),
      sendConnection: async (text) => {
        const client = await Bun.connect({
          hostname: '127.0.0.1',
          port: udp.port,
          socket: {
            open: (opened) => {
              opened.write(text);
            },
            data: () => {},
            error: () => {},
          },
        });

        return () => {
          client.end();
        };
      },
    },
    {
      startTimer,
      timeoutMs: DRAIN_TIMEOUT_MS,
    },
  );

  const bind = () =>
    Bun.listen<{
      buffered: Buffer;
      pendingReplies: number;
      inputEnded: boolean;
      release: (() => void) | null;
      untrack: () => void;
      stopOpenTimer: (() => void) | null;
    }>({
      hostname: '0.0.0.0',
      port: udp.port,
      allowHalfOpen: true,
      socket: {
        open: (socket) => {
          const lease = findLease({ outsideIp: socket.remoteAddress });
          const release = lease === null ? null : open.tryClaim(lease.leaseId);
          const untrack = drain.trackSocket(socket);

          socket.data = {
            buffered: Buffer.alloc(0),
            pendingReplies: 0,
            inputEnded: false,
            release,
            untrack,
            stopOpenTimer: null,
          };

          // a connection from the host itself may be a drain's marker, which sends its text first
          const isHost = lease === null && isLoopback(socket.remoteAddress);

          if (isRefused(toSource(socket)) || (release === null && !isHost)) {
            socket.end();

            return;
          }

          socket.data.stopOpenTimer = startTimer(() => {
            socket.end();
          }, limits.maxOpenS * 1000);
        },
        end: (socket) => {
          socket.data.inputEnded = true;

          if (socket.data.pendingReplies === 0) {
            socket.end();
          }
        },
        close: (socket) => {
          socket.data.stopOpenTimer?.();
          socket.data.release?.();
          socket.data.untrack();
        },
        data: (socket, chunk) => {
          if (isLoopback(socket.remoteAddress)) {
            if (drain.settleStream(socket, chunk)) {
              socket.end();
            }

            return;
          }

          if (socket.data.release === null || isRefused(toSource(socket))) {
            return;
          }

          socket.data.buffered = Buffer.concat([socket.data.buffered, chunk]);

          for (;;) {
            const buffered = socket.data.buffered;
            const length = buffered.byteLength >= 2 ? buffered.readUInt16BE(0) : -1;

            if (length < 0 || buffered.byteLength < 2 + length) {
              return;
            }

            const message = new Uint8Array(buffered.subarray(2, 2 + length));

            socket.data.buffered = buffered.subarray(2 + length);

            drain.trackWork(
              socket.remoteAddress,
              sendTcpReply(handle, socket, message, { reportError, isRefused }),
            );
          }
        },
      },
    });

  const tcp = (() => {
    try {
      return bind();
    } catch (error) {
      udp.close();
      throw error;
    }
  })();

  return {
    port: udp.port,
    stop: () => {
      udp.close();
      tcp.stop(true);
    },
    drainSource: drain.drain,
  };
}

function isLoopback(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

interface ReplyHooks {
  readonly reportError: (error: unknown) => void;
  readonly isRefused: (source: Readonly<QuerySource>) => boolean;
}

interface RemotePeer {
  readonly remoteAddress: string;
  readonly remotePort: number;
}

function toSource(socket: RemotePeer): QuerySource {
  return { address: socket.remoteAddress, port: socket.remotePort };
}

interface UdpQuery {
  readonly socket: { readonly send: (data: Uint8Array, port: number, address: string) => boolean };
  readonly data: Uint8Array;
  readonly remotePort: number;
  readonly address: string;
}

// Bun throws a pending ICMP error from the next send when that send comes
// before the loop reads it, so a failed reply goes where socket errors go
async function sendUdpReply(
  handle: QueryHandler,
  query: UdpQuery,
  hooks: ReplyHooks,
): Promise<void> {
  try {
    const source = { address: query.address, port: query.remotePort };

    const reply = await handle(source, new Uint8Array(query.data));

    // a reply to a lease that is going must not reach the lease that takes its address
    if (hooks.isRefused(source)) {
      return;
    }

    query.socket.send(reply, query.remotePort, query.address);
  } catch (error) {
    hooks.reportError(error);
  }
}

interface TcpClient extends RemotePeer {
  readonly data: { pendingReplies: number; inputEnded: boolean };
  readonly write: (data: Uint8Array) => number;
  readonly end: () => void;
}

// RFC 1035 4.2.2: each message has a two-byte length in front
async function sendTcpReply(
  handle: QueryHandler,
  socket: TcpClient,
  message: Uint8Array,
  hooks: ReplyHooks,
): Promise<void> {
  const state = socket.data;

  state.pendingReplies++;

  try {
    const reply = await handle(toSource(socket), message);

    if (hooks.isRefused(toSource(socket))) {
      return;
    }

    const framed = Buffer.alloc(2 + reply.byteLength);

    framed.writeUInt16BE(reply.byteLength, 0);
    framed.set(reply, 2);
    socket.write(framed);
  } catch (error) {
    hooks.reportError(error);
  } finally {
    state.pendingReplies--;

    if (state.inputEnded && state.pendingReplies === 0) {
      socket.end();
    }
  }
}
