import type { Socket } from 'node:net';
import {
  FRAME_TYPES,
  LogCursorSchema,
  OKSchema,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { Request } from '@impz/agent-protocol';
import { writeFrame } from './write-frame';

const LOG_BYTES = 10 * 1024 * 1024;
const BLOCK_BYTES = 64 * 1024;

interface LogSnapshot {
  readonly start: number;
  readonly bytes: Uint8Array;
}

export function createGuestServiceLog(inode: number, initial?: LogSnapshot) {
  const base = initial?.start ?? 0;
  let buffer = initial === undefined ? new Uint8Array() : new Uint8Array(initial.bytes);
  let length = buffer.byteLength;

  const followers = new Set<Socket>();

  const append = (bytes: Uint8Array): void => {
    if (length + bytes.byteLength > buffer.byteLength && buffer.byteLength < LOG_BYTES) {
      const size = Math.max(length + bytes.byteLength, buffer.byteLength * 2, BLOCK_BYTES);

      const grown = new Uint8Array(Math.min(size, LOG_BYTES));

      grown.set(buffer);

      buffer = grown;
    }

    length += bytes.byteLength;

    const kept = bytes.subarray(-LOG_BYTES);
    const at = (length - kept.byteLength) % LOG_BYTES;
    const first = Math.min(kept.byteLength, LOG_BYTES - at);

    buffer.set(kept.subarray(0, first), at);
    buffer.set(kept.subarray(first));
  };

  const snapshot = (): LogSnapshot => {
    if (length <= LOG_BYTES) {
      return { start: base, bytes: buffer.slice(0, length) };
    }

    const oldest = length % LOG_BYTES;

    const bytes = new Uint8Array(LOG_BYTES);

    bytes.set(buffer.subarray(oldest));
    bytes.set(buffer.subarray(0, oldest), LOG_BYTES - oldest);

    return { start: base + length - LOG_BYTES, bytes };
  };

  const writeLog = (socket: Socket, bytes: Uint8Array, start: number): void => {
    for (let at = 0; at < bytes.byteLength; at += BLOCK_BYTES) {
      const chunk = bytes.subarray(at, at + BLOCK_BYTES);

      writeFrame(socket, encodeFrame(FRAME_TYPES.stdout, chunk));

      writeFrame(
        socket,
        encodeMessageFrame(FRAME_TYPES.cursor, LogCursorSchema, {
          inode,
          offset: start + at + chunk.byteLength,
        }),
      );
    }
  };

  return {
    snapshot,
    write: (bytes: Uint8Array): void => {
      const start = base + length;

      append(bytes);

      for (const socket of followers) {
        writeLog(socket, bytes, start);
      }
    },
    open: (socket: Socket, request: Request): void => {
      const saved = snapshot();
      const start = saved.start;
      const bytes = saved.bytes;
      const cursor = request.cursor;
      let offset = start;

      if (cursor === undefined) {
        offset += getTailOffset(bytes, request.lines ?? 0);
      } else if (
        cursor.inode === inode &&
        cursor.offset >= start &&
        cursor.offset <= base + length
      ) {
        offset = cursor.offset;
      }

      writeFrame(socket, encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
      writeLog(socket, bytes.subarray(offset - start), offset);

      if (request.follow !== true) {
        socket.end(encodeFrame(FRAME_TYPES.stdoutEof));

        return;
      }

      followers.add(socket);

      socket.once('close', () => {
        followers.delete(socket);
      });
    },
    close: (): void => {
      for (const socket of followers) {
        socket.destroy();
      }

      followers.clear();
    },
  };
}

const NEWLINE = 0x0a;

function getTailOffset(bytes: Uint8Array, lines: number): number {
  if (lines === 0) {
    return bytes.byteLength;
  }

  let found = 0;

  for (let at = bytes.byteLength - 2; at >= 0; at -= 1) {
    if (bytes[at] === NEWLINE) {
      found += 1;

      if (found === lines) {
        return at + 1;
      }
    }
  }

  return 0;
}
