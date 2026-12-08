// what a refusal says, when the answer is a plain one of the older kind
export function describePeerStatus(response: Response, bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes.subarray(0, 300));

  return `the target answered ${String(response.status)}${text === '' ? '' : ` ${text}`}`;
}
