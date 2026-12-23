interface ConnectProbe {
  // Each is a shell word in double quotes, so a script can pass one of its own variables.
  readonly proxyHost: string;
  readonly target: string;
}

// Shell text that prints the status the broker's CONNECT proxy answers with. busybox nc stops at the
// end of its stdin, so a FIFO holds its stdin open until the time limit ends it. The subshell keeps
// fd 3 from the caller, and the brace group keeps `$(` from making `$((`, which shells read as math.
export function buildConnectProbe(probe: ConnectProbe): string {
  const steps = [
    'fifo=$(mktemp -u) && mkfifo "$fifo" && exec 3<> "$fifo" && rm "$fifo"',
    String.raw`printf 'CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n' "${probe.target}" "${probe.target}" >&3`,
    `timeout 3 nc -w 5 "${probe.proxyHost}" 7081 <&3 2> /dev/null | head -n 1 | cut -d ' ' -f 2`,
  ];

  return `{ (${steps.join(' && ')}); }`;
}
