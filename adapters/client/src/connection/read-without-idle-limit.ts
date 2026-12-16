// Bun's own fetch option, which a proxy sets to pass on an answer's encoding
// as it came
export type NoIdleLimitInit = RequestInit & { readonly decompress?: boolean };

// Bun's fetch ends an answer that stays silent for 360 s, and only
// `timeout: false` lifts that limit; a runtime without the option ignores it.
export function readWithoutIdleLimit(
  input: string | Request,
  init: Readonly<NoIdleLimitInit> = {},
): Promise<Response> {
  return fetch(input, { ...init, timeout: false });
}
