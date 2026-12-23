const NEWLINE = 0x0a;

export interface GuestStderr {
  readonly write: (data: Uint8Array) => void;

  // starts a new line when the tool's last one has no end, so an error of impz's own has a line to
  // itself
  readonly end: () => void;
}

export function createGuestStderr(writeOut: (data: Uint8Array) => void): GuestStderr {
  let last = NEWLINE;

  return {
    write: (data) => {
      last = data.at(-1) ?? last;

      writeOut(data);
    },
    end: () => {
      if (last !== NEWLINE) {
        writeOut(Uint8Array.of(NEWLINE));

        last = NEWLINE;
      }
    },
  };
}
