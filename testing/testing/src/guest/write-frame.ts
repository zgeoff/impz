import type { Socket } from 'node:net';

// Says whether the socket could still take the frame. `onSent` runs once the socket has sent it, and
// never when the write fails.
export function writeFrame(socket: Socket, frame: Uint8Array, onSent?: () => void): boolean {
  if (!socket.writable) {
    return false;
  }

  socket.write(frame, (failure) => {
    if (failure === undefined || failure === null) {
      onSent?.();
    }
  });

  return true;
}
