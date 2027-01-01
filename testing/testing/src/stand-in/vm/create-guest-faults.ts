import type { Socket } from 'node:net';
import { create, toJson } from '@bufbuild/protobuf';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  ServiceStatusSchema,
  buildFrameDecoder,
  decodeJsonPayload,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentErrorCode, Request } from '@impz/agent-protocol';
import { isOneOf, isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';

interface OpFailure {
  readonly code: AgentErrorCode;
  readonly message: string;
}

export interface GuestFaultOptions {
  // the ops an older agent doesn't know, which it answers with UNKNOWN_OP
  readonly lacks?: readonly string[] | undefined;

  // an agent from before the services API, which lists these services of its image, says nothing of
  // their definitions, and knows no other services op
  readonly imageServices?: readonly MessageInitShape<typeof ServiceStatusSchema>[] | undefined;
}

const SERVICE_CHANGES = [
  'services.add',
  'services.add-checked',
  'services.remove',
  'services.remove-checked',
  'services.restart',
  'services.restart-checked',
] as const;

// What a test makes go wrong between impd and the test guest: an op that fails, an answer that
// never comes or comes late, and an agent that is too old for an op.
export function createGuestFaults(options: Readonly<GuestFaultOptions>) {
  const failures = new Map<string, OpFailure>();
  const held = new Map<string, (release: () => void) => void>();

  const cut: { next: 'before' | 'after' | null } = { next: null };

  return {
    // answers a request in place of the guest; false leaves it to the guest
    answerFirst: (socket: Socket, request: Request): boolean => {
      if (cut.next === 'before' && isOneOf(request.op, SERVICE_CHANGES)) {
        cut.next = null;

        socket.end();

        return true;
      }

      const service = request.service ?? request.def?.name ?? '';
      const failure = failures.get(`${request.op} ${service}`) ?? failures.get(request.op);

      if (failure !== undefined) {
        sendError(socket, failure);

        return true;
      }

      if (request.op === 'services.list' && options.imageServices !== undefined) {
        sendOldList(socket, options.imageServices);

        return true;
      }

      if (
        options.lacks?.includes(request.op) === true ||
        (options.imageServices !== undefined && request.op.startsWith('services.'))
      ) {
        sendError(socket, { code: 'UNKNOWN_OP', message: `unknown op ${request.op}` });

        return true;
      }

      return false;
    },

    sendServiceAnswer: (socket: Socket, request: Request, frame: Uint8Array): void => {
      if (cut.next === 'after' && isOneOf(request.op, SERVICE_CHANGES) && !isRefusalFrame(frame)) {
        cut.next = null;

        socket.end();

        return;
      }

      const hold = held.get(request.op);

      held.delete(request.op);

      if (hold === undefined) {
        socket.end(frame);
      } else {
        hold(() => {
          socket.end(frame);
        });
      }
    },

    // fails each request of the op, or only those that name the service, until the returned
    // function ends the fault
    failOp: (op: string, failure: OpFailure, service?: string): (() => void) => {
      const key = service === undefined ? op : `${op} ${service}`;

      failures.set(key, failure);

      return () => {
        if (failures.get(key) === failure) {
          failures.delete(key);
        }
      };
    },

    // ends the connection of the next add, remove or restart of a service with no answer, before
    // or after the guest makes the change
    cutNextServiceChange: (when: 'before' | 'after'): void => {
      cut.next = when;
    },

    // holds the answer that the guest has made to the next request of the op, and resolves with
    // what sends it
    holdNextAnswer: (op: 'services.list' | 'services.reconcile'): Promise<() => void> => {
      invariant(!held.has(op), `the next answer to ${op} is held already`);

      const answer = Promise.withResolvers<() => void>();

      held.set(op, answer.resolve);

      return answer.promise;
    },
  };
}

function sendError(socket: Socket, error: OpFailure): void {
  socket.end(encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error }));
}

// The schema's encoder always writes image_user, so this answer is plain JSON.
function sendOldList(
  socket: Socket,
  services: readonly MessageInitShape<typeof ServiceStatusSchema>[],
): void {
  socket.end(
    encodeJsonFrame(FRAME_TYPES.response, {
      services: services.map((service) =>
        toJson(ServiceStatusSchema, create(ServiceStatusSchema, service), {
          useProtoFieldName: true,
          alwaysEmitImplicit: true,
        }),
      ),
    }),
  );
}

function isRefusalFrame(bytes: Uint8Array): boolean {
  return buildFrameDecoder()
    .push(bytes)
    .some((frame) => {
      const answer = decodeJsonPayload(frame);

      return isRecord(answer) && answer['error'] !== undefined;
    });
}
