export function buildStubTunnelPeer() {
  const sent: unknown[] = [];
  const binary: string[] = [];
  const closed: { code: number | null; reason: string } = { code: null, reason: '' };

  const peer = {
    sendText: (text: string) => {
      sent.push(JSON.parse(text));
    },
    sendBinary: (data: Uint8Array) => {
      binary.push(new TextDecoder().decode(data));
    },
    close: (code: number, reason: string) => {
      closed.code = code;
      closed.reason = reason;
    },
  };

  return { peer, sent, binary, closed };
}
