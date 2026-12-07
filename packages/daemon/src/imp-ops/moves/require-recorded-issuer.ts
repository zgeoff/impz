import { ImpdError } from '../../platform/errors/impd-error';

// A send from before moves were signed records no target host, so it needs a new ticket
export function requireRecordedIssuer(name: string, recorded: string | null): string {
  if (recorded === null) {
    throw new ImpdError('CONFLICT', {
      message: `${name}'s send records no target host: resume it with a new ticket and the target's issuer as peer`,
      data: { kind: 'imp' as const, name },
    });
  }

  return recorded;
}
