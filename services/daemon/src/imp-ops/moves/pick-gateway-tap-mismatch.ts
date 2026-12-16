interface GatewayTap {
  // where the tap sits: on the host, or in the namespace of the imp's lease
  readonly place: 'host' | 'netns';
  readonly name: string;

  // null when the tap is not there
  readonly mac: string | null;

  // the MAC that the guest knows its gateway by
  readonly gatewayMac: string;
}

// Why the tap cannot stand in for the guest's gateway after a move, or null when it can.
export function pickGatewayTapMismatch(tap: Readonly<GatewayTap>): string | null {
  if (tap.mac === null) {
    return tap.place === 'host'
      ? `it has no tap ${tap.name} since a restart; wake it once first`
      : `its namespace has no tap ${tap.name}; wake it once first`;
  }

  if (tap.mac === tap.gatewayMac) {
    return null;
  }

  return tap.place === 'host'
    ? `its tap ${tap.name} has a MAC from before slot MACs (${tap.mac})`
    : `its namespace's tap ${tap.name} has MAC ${tap.mac}, not the gateway MAC ${tap.gatewayMac} that the guest holds`;
}
