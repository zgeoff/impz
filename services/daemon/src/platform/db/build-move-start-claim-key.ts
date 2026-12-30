export function buildMoveStartClaimKey(operationId: string, ticketId?: string): string {
  return ticketId === undefined
    ? `starting/${operationId}`
    : `starting-ticket/${encodeURIComponent(operationId)}/${ticketId}`;
}

export function readMoveStartClaimKey(key: string) {
  if (key.startsWith('starting/')) {
    return { operationId: key.slice('starting/'.length), ticketId: undefined };
  }

  if (key.startsWith('starting-ticket/')) {
    const suffix = key.slice('starting-ticket/'.length);
    const divider = suffix.indexOf('/');

    if (divider > 0) {
      return {
        operationId: decodeURIComponent(suffix.slice(0, divider)),
        ticketId: suffix.slice(divider + 1),
      };
    }
  }

  return null;
}
