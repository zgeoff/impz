import { ORPCError } from '@orpc/server';

// The router answers a refusal as a response, so the audit reads the failure back from it
export async function readRoutedFailure(
  response: Readonly<{ status: number; text: () => Promise<string> }>,
): Promise<Error | null> {
  if (response.status < 400) {
    return null;
  }

  const text = await response.text();

  const parsed = ((): unknown => {
    try {
      const value: unknown = JSON.parse(text);

      return value;
    } catch {
      return null;
    }
  })();

  const message =
    parsed !== null && typeof parsed === 'object' && 'message' in parsed
      ? String(parsed.message)
      : text;

  const code =
    parsed !== null && typeof parsed === 'object' && 'code' in parsed
      ? String(parsed.code)
      : 'INTERNAL_SERVER_ERROR';

  return new ORPCError(code, { status: response.status, message });
}
