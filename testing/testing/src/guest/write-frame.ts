import type { Socket } from 'node:net';

// says whether the socket could still take the frame
export function writeFrame(socket: Socket, frame: Uint8Array): boolean {
  if (!socket.writable) {
    return false;
  }

  socket.write(frame);

  return true;
}
