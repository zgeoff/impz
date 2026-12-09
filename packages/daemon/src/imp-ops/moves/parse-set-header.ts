import { MOVE_HEADER_ANNOTATION, MoveHeaderSchema } from './move-header';
import type { MoveHeader } from './move-header';

// The header that a set's index carries, or why it is not one. A header with a warm part is one of
// a move that this host does not take over a set.
export function parseSetHeader(
  annotations: Readonly<Record<string, string>>,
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

  if (parsed.data.warm !== null) {
    return {
      refusal: 'the set is for a warm move, which this host does not take over a set',
    };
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
