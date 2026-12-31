import { MoveOpenReplySchema } from '@impz/api';
import type { MoveOpenReply, MoveOpenRequest } from '@impz/api';
import { formatValidationIssues } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import { PeerAnswerError } from '../../features/moves/peers/peer-answer-error';
import { sendToPeer } from '../../features/moves/peers/send-to-peer';
import type { PeerDeps } from '../../features/moves/peers/send-to-peer';
import type { PeerRanges } from '../../host-net/net/build-peer-ranges';
import { ImpdError } from '../../platform/errors/impd-error';
import { readJsonBody } from './read-json-body';
import { requireHostUrl } from './require-host-url';

interface OpenTarget {
  // the trusted host's issuer, and the URL that its trust recorded
  readonly issuer: string;
  readonly url: string | null;
}

// What each refusal of the open call tells its sender to change. A receiver words its refusals in
// fixed text, and the answer's own words are never passed on.
const REFUSALS: Readonly<Record<string, string>> = {
  PRECONDITION_FAILED: 'has IMP_MOVE_SETS off: turn it on there',
  CONFLICT: 'already has an imp or a move with this name: rename the imp, or remove that one',
  DISK_FULL: 'has no room for this imp: free disk space there',
  TOO_MANY_REQUESTS: 'holds too many open moves: wait for them to finish or expire',
  UNAUTHORIZED:
    'refused this request: check that it trusts this host, and that the two clocks agree',
};

// Asks a trusted host to open a move over a set, and returns the ticket it mints. The URL is
// checked again here, before the dial, and the request follows no redirect.
export async function openMoveOnPeer(
  deps: PeerDeps & Readonly<{ ranges: Pick<PeerRanges, 'isAllowed'> }>,
  target: Readonly<OpenTarget>,
  input: Readonly<MoveOpenRequest>,
): Promise<MoveOpenReply> {
  if (target.url === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${target.issuer} has no URL on record: run impz hosts untrust, then impz hosts trust with --url`,
    });
  }

  const peer = requireHostUrl(deps.ranges, target.url);

  const unsupported = new ImpdError('PRECONDITION_FAILED', {
    message: `${target.issuer} does not take moves over sets: upgrade it`,
  });

  const unauthorized = new ImpdError('PRECONDITION_FAILED', {
    message: `${target.issuer} refused the call without a signed answer: it does not take moves over sets (upgrade it), or it does not trust this host (check that it does)`,
  });

  const response = await sendToPeer(deps, {
    peer,
    path: '/move/open',
    issuer: target.issuer,
    init: {
      body: JSON.stringify(input),
      extraHeaders: { 'content-type': 'application/json' },
    },
  }).catch((error: unknown) => {
    if (error instanceof PeerAnswerError && error.status === 404) {
      throw unsupported;
    }

    // A peer without the route refuses the call unsigned, because it requires a ticket header that
    // this call has none of, and a peer that does not trust this host refuses it unsigned too.
    if (error instanceof PeerAnswerError && error.status === 401) {
      throw unauthorized;
    }

    // a receiver that is down, silent or answers unsigned gets the 502 that impd gives any other
    // failure to reach what it calls
    throw new ImpdError('BAD_GATEWAY', {
      message: `the open of the move on ${target.issuer} failed: ${getErrorMessage(error)}`,
      cause: error,
    });
  });

  if (response.status === 404) {
    throw unsupported;
  }

  const body = await readJsonBody(response);

  if (!response.ok) {
    const warm = readWarmRefusal(body);

    if (warm !== null) {
      throw new ImpdError('PRECONDITION_FAILED', { message: warm });
    }

    const code = readCode(body);
    const refusal = REFUSALS[code];

    // a newer sender's field that this receiver does not know comes back as a BAD_REQUEST that
    // names it
    const detail =
      code === 'BAD_REQUEST' ? ` BAD_REQUEST${formatValidationIssues(readData(body))}` : '';

    throw new ImpdError('PRECONDITION_FAILED', {
      message:
        refusal === undefined
          ? `${target.issuer} refused to open the move (${String(response.status)}${detail})`
          : `${target.issuer} ${refusal}`,
    });
  }

  const reply = MoveOpenReplySchema.parse(body);

  // a receiver picks one of the forms the sender offered, and the sender publishes only that one
  if (!input.formats.includes(reply.format)) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${target.issuer} picked ${reply.format}, which this host did not offer`,
    });
  }

  return reply;
}

// The reason that a receiver gives for refusing a warm move, which its caller reads to move the imp
// cold instead. Any other refusal has a fixed text of the sender's own.
function readWarmRefusal(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }

  const isWarm =
    readCode(body) === 'PRECONDITION_FAILED' &&
    'data' in body &&
    typeof body.data === 'object' &&
    body.data !== null &&
    'refusal' in body.data &&
    body.data.refusal === 'warm';

  return isWarm && 'message' in body && typeof body.message === 'string' ? body.message : null;
}

function readCode(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'code' in body) {
    return typeof body.code === 'string' ? body.code : '';
  }

  return '';
}

function readData(body: unknown): unknown {
  return typeof body === 'object' && body !== null && 'data' in body ? body.data : undefined;
}
