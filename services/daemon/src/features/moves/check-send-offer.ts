import { ZodError } from 'zod';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import type { MoveHeader } from './move-header';
import { parseSetHeader } from './parse-set-header';

// Whether the imp still has what its set offered: `probeOffer` compares the offered grants with the
// ones the imp has now.
export async function checkSendOffer(
  ticket: Readonly<SendTicketRecord>,
  annotations: Readonly<Record<string, string>>,
  probeOffer: (offered: MoveHeader['imp']) => Promise<boolean>,
): Promise<boolean> {
  try {
    const parsed = parseSetHeader(annotations, null);

    if ('refusal' in parsed || parsed.header.imp.id !== ticket.imp_id) {
      return false;
    }

    return await probeOffer(parsed.header.imp);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) {
      return false;
    }

    throw error;
  }
}
