interface OpenMove {
  readonly ticket: string;
  readonly imp: Readonly<{ name: string }>;
}

export function pickOwnedTickets(
  moves: readonly Readonly<OpenMove>[],
  isOwned: (name: string) => boolean,
): string[] {
  return moves.filter((move) => isOwned(move.imp.name)).map((move) => move.ticket);
}
