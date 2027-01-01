import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Stop } from '../../../core/tables/types';
import { sendToPeer } from '../peers/send-to-peer';
import type { PeerDeps } from '../peers/send-to-peer';
import type { TrustedIssuer } from '../trust/types';
import { MoveIndexSchema, PEER_CALLS, PEER_CALL_PREFIX, PEER_READS } from './constants';
import type { PeerAnswer, PeerAsk, PeerCallName, PeerCalls } from './types';

// a file read ends when no byte comes for this long, however many came before
const IDLE_MS = 60_000;

// each answer under its own name, so one generic call reads the right one
const ANSWERS: { readonly [Name in PeerCallName]: z.ZodType<PeerAnswer<Name>> } = {
  check: PEER_CALLS.check.answer,
  open: PEER_CALLS.open.answer,
  accept: PEER_CALLS.accept.answer,
  done: PEER_CALLS.done.answer,
  drop: PEER_CALLS.drop.answer,
};

// The signed calls of one host on another. An answer that its key didn't sign throws, and so does
// silence; a signed refusal is an answer.
export function createPeerCalls(deps: PeerDeps): PeerCalls {
  const sendCall = async <Name extends PeerCallName>(
    peer: TrustedIssuer,
    call: Name,
    ask: PeerAsk<Name>,
    signal: Stop,
  ): Promise<PeerAnswer<Name> | Refused> => {
    const path = `${PEER_CALL_PREFIX}${call}`;

    const response = await sendToPeer(deps, {
      peer: requireURL(peer),
      path,
      issuer: peer.issuer,
      ...('ticket' in ask && { ticket: ask.ticket }),
      init: {
        body: JSON.stringify(ask),
        signal,
        extraHeaders: { 'content-type': 'application/json' },
      },
    });

    const answer = await readAnswer(path, response, ANSWERS[call]);

    // The peer checks the signature of this host. The same code from this host is about its caller.
    return isRefused(answer) && answer.code === 'UNAUTHORIZED'
      ? buildRefused('UNTRUSTED_HOST', `${peer.name} refused this host: ${answer.message}`)
      : answer;
  };

  return {
    callPeer: async (peer, call, ask, signal) => {
      if (call !== 'check') {
        return sendCall(peer, call, ask, signal);
      }

      // nothing has begun, so a host that can't be asked is a refusal
      try {
        return await sendCall(peer, call, ask, signal);
      } catch (error) {
        signal.throwIfAborted();

        return buildRefused(
          'PEER_UNREACHABLE',
          `${peer.name} did not answer: ${getErrorMessage(error)}. Check that it is up, trusts this host and runs the same release.`,
        );
      }
    },
    readIndex: async (peer, ticket, signal) => {
      const response = await sendToPeer(deps, {
        method: 'GET',
        peer: requireURL(peer),
        path: PEER_READS.index,
        ticket,
        issuer: peer.issuer,
        init: { signal, deadlineMs: IDLE_MS },
      });

      return readAnswer(PEER_READS.index, response, MoveIndexSchema);
    },
    readPeer: async (peer, file, signal) => {
      const hex = file.digest.slice('sha256:'.length);
      const path = `${PEER_READS.blobPrefix}${hex}`;
      const isPart = file.fromByte > 0;

      const response = await sendToPeer(deps, {
        method: 'GET',
        peer: requireURL(peer),
        path,
        ticket: file.ticket,
        issuer: peer.issuer,
        init: {
          signal,
          ...(isPart && { extraHeaders: { range: `bytes=${String(file.fromByte)}-` } }),
        },
        stream: { sha256Hex: hex, idleMs: IDLE_MS },
      });

      if (response.status === (isPart ? 206 : 200) && response.body !== null) {
        return response.body;
      }

      // the bytes of a blob have no limit, so they are never read as an answer
      if (response.ok) {
        await response.body?.cancel();

        throw new Error(`${path}: the other host answered from another byte`);
      }

      return readAnswer(path, response, z.never());
    },
  };
}

function requireURL(peer: TrustedIssuer): string {
  if (peer.url === null) {
    throw new Error(`${peer.name} has no URL here: trust it again, with its URL`);
  }

  return peer.url;
}

const RefusedSchema = z.object({
  kind: z.literal('refused'),
  code: z.string(),
  message: z.string(),
  data: z.json().optional(),
});

async function readAnswer<T>(
  path: string,
  response: Response,
  schema: z.ZodType<T>,
): Promise<T | Refused> {
  const body: unknown = await response.json();

  const refused = RefusedSchema.safeParse(body);

  if (refused.success) {
    return buildRefused(refused.data.code, refused.data.message, refused.data.data);
  }

  const parsed = response.ok ? schema.safeParse(body) : null;

  if (parsed?.success !== true) {
    throw new Error(`${path}: the other host answered ${String(response.status)}`);
  }

  return parsed.data;
}
