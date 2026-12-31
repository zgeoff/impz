const LOOPBACK_TARGET = /^http:\/\/127\.0\.0\.1:(?<port>\d+)$/v;

interface SlotPorts {
  readonly first: number;
  readonly count: number;
}

// A target on one of the slots' tailnet ports on loopback: what impd served a tailnet service to before it
// served sockets.
export function isSlotTarget(target: string, ports: SlotPorts): boolean {
  const port = Number(LOOPBACK_TARGET.exec(target)?.groups?.['port']);

  return port >= ports.first && port < ports.first + ports.count;
}
