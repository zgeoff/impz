import { MOVE_HEADER_ANNOTATION, MoveHeaderSchema } from './move-header';
import type { MoveHeader } from './move-header';

// The header that a set's index carries, or why it is not one. The header has a warm part exactly
// when the ticket was opened for one. Only the receiver stores that choice.
export function parseSetHeader(
  annotations: Readonly<Record<string, string>>,
  isTicketWarm: boolean | null,
): { readonly header: MoveHeader } | { readonly refusal: string } {
  const text = annotations[MOVE_HEADER_ANNOTATION];

  if (text === undefined) {
    return { refusal: 'the set carries no move header' };
  }

  const parsed = MoveHeaderSchema.safeParse(parseJson(text));

  if (!parsed.success) {
    return {
      refusal: `the set's header is not valid: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.')} ${issue.message}`)
        .join('; ')}`,
    };
  }

  if (isTicketWarm === true && parsed.data.warm === null) {
    return { refusal: 'the ticket is for a warm move, and the set is cold' };
  }

  if (isTicketWarm === false && parsed.data.warm !== null) {
    return { refusal: 'the set is for a warm move, and its ticket is cold' };
  }

  return { header: parsed.data };
}

function parseJson(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);

    return parsed;
  } catch {
    return null;
  }
}
