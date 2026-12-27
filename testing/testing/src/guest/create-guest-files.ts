import type { Socket } from 'node:net';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  FilesRemovedSchema,
  OKSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { Request } from '@impz/agent-protocol';
import { FILE_DATA_MAX_BYTES, FilePathSchema } from '@impz/api';

export interface GuestFiles {
  readonly handleRequest: (socket: Socket, request: Request) => void;
  readonly findFile: (path: string) => Uint8Array | undefined;
  readonly clear: () => void;
}

export function createGuestFiles(): GuestFiles {
  const files = new Map<string, Uint8Array>();
  const directories = new Set<string>();

  const handleRequest = (socket: Socket, request: Request): void => {
    const path = request.path ?? '';

    if (!FilePathSchema.safeParse(path).success) {
      socket.end(buildBadRequest(`path ${path} is not allowed`));

      return;
    }

    if (directories.has(path)) {
      socket.end(buildBadRequest(`${path} is not a regular file`));

      return;
    }

    if (request.op === 'files.remove') {
      socket.end(
        encodeMessageFrame(FRAME_TYPES.response, FilesRemovedSchema, {
          removed: files.delete(path),
        }),
      );

      return;
    }

    const data = request.data ?? new Uint8Array();

    if (data.byteLength > FILE_DATA_MAX_BYTES) {
      socket.end(buildBadRequest(`data is ${data.byteLength} bytes, over the cap`));

      return;
    }

    for (const separator of path.matchAll(/\//gu)) {
      const parent = path.slice(0, separator.index);

      if (files.has(parent)) {
        socket.end(buildBadRequest(`${parent} is not a directory`));

        return;
      }

      directories.add(parent);
    }

    files.set(path, new Uint8Array(data));
    socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
  };

  return {
    handleRequest,
    findFile: (path) => {
      const data = files.get(path);

      return data === undefined ? undefined : Uint8Array.from(data);
    },
    clear: () => {
      files.clear();
      directories.clear();
    },
  };
}

function buildBadRequest(message: string): Uint8Array {
  return encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
    error: { code: 'BAD_REQUEST', message },
  });
}
