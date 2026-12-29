import type { Socket } from 'node:net';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  ReidentifiedSchema,
  ThawedSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentErrorCode, Reidentify, Request } from '@impz/agent-protocol';
import type { StubVmStart } from '@impz/testing/stand-in/vm/build-stub-vmm';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';

interface GuestControlOptions {
  readonly readClock: () => number;
  readonly endOldBoot: (except?: Socket) => void;
}

export interface GuestControl {
  readonly startOnVm: (vm: StubVmStart) => void;
  readonly handleRequest: (socket: Socket, request: Request) => void;
}

const DEFAULT_FREEZE_TIMEOUT_MS = 30_000;

export function createGuestControl(options: GuestControlOptions): GuestControl {
  let current: StubVmStart | undefined;
  let thawAtMs = 0;

  return {
    startOnVm: (vm) => {
      current = vm;

      if (vm.purpose !== 'wake') {
        thawAtMs = 0;
      }

      vm.bindGuestControl({
        endOldBoot: options.endOldBoot,
        probeFrozen: () => options.readClock() < thawAtMs,
      });
    },
    handleRequest: (socket, request) => {
      const vm = current;

      invariant(vm !== undefined, 'no VM is serving the guest');

      const nowMs = options.readClock();

      match(request.op)
        .with('freeze', () => {
          if (nowMs < thawAtMs) {
            sendError(socket, 'FROZEN', 'the root filesystem is already frozen');

            return;
          }

          const timeoutMs = request.timeoutMs ?? 0;

          thawAtMs = nowMs + (timeoutMs > 0 ? timeoutMs : DEFAULT_FREEZE_TIMEOUT_MS);

          sendOK(socket);
        })
        .with('thaw', () => {
          const freezeHeld = nowMs < thawAtMs;

          thawAtMs = 0;

          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ThawedSchema, { ok: true, freezeHeld }),
          );
        })
        .with('grow', () => {
          if (request.diskBytes === undefined || request.diskBytes <= 0) {
            sendError(socket, 'BAD_REQUEST', 'disk_bytes is required');

            return;
          }

          if (nowMs < thawAtMs) {
            sendError(socket, 'FROZEN', 'the root filesystem is already frozen');

            return;
          }

          vm.growDrive(request.diskBytes);

          sendOK(socket);
        })
        .with('resumed', () => {
          if ((request.unixMs ?? 0) <= 0) {
            sendError(socket, 'BAD_REQUEST', 'unix_ms is required');

            return;
          }

          sendOK(socket);
        })
        .with('shutdown', () => {
          socket.once('finish', vm.shutdown);

          sendOK(socket);
        })
        .with('reidentify', () => {
          const identity = request.reidentify;
          const error = findIdentityError(identity);

          if (error !== undefined) {
            sendError(socket, 'BAD_REQUEST', error);

            return;
          }

          invariant(identity !== undefined, 'a valid identity has a claim ID');

          const bootId = vm.reidentifyGuest(
            {
              claimId: identity.claimId,
              hostname: identity.hostname,
              machineId: identity.machineId,
              seed: identity.seed,
              isHostKeyReset: identity.resetHostKeys,
            },
            () => {
              options.endOldBoot(socket);
            },
          );

          if (bootId === undefined) {
            sendError(socket, 'UNKNOWN_OP', 'unknown op reidentify');

            return;
          }

          socket.end(encodeMessageFrame(FRAME_TYPES.response, ReidentifiedSchema, { bootId }));
        })
        .otherwise(() => {
          // Only a parked template accepts claim. This socket serves a running guest.
          sendError(socket, 'UNKNOWN_OP', `unknown op ${request.op}`);
        });
    },
  };
}

function sendError(socket: Socket, code: AgentErrorCode, message: string): void {
  socket.end(
    encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error: { code, message } }),
  );
}

function sendOK(socket: Socket): void {
  socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
}

function findIdentityError(identity: Reidentify | undefined): string | undefined {
  if (identity === undefined || identity.claimId === '') {
    return 'reidentify needs a claim_id';
  }

  if (
    identity.hostname === '' ||
    Buffer.byteLength(identity.hostname) > 64 ||
    /[\p{White_Space}\p{Cc}]/u.test(identity.hostname)
  ) {
    return 'reidentify needs a hostname of 1 to 64 bytes of UTF-8, with no space or control character';
  }

  if (!/^[\da-f]{32}$/u.test(identity.machineId)) {
    return 'reidentify needs a machine_id of 32 lower-case hex digits';
  }

  if (identity.seed.byteLength < 32) {
    return `reidentify needs a seed of at least 32 bytes, got ${String(identity.seed.byteLength)}`;
  }

  return undefined;
}
