import { MoveHeaderRefusedError } from './move-header-refused-error';

export function requireTicketedName(ticketName: string, headerName: string): void {
  if (headerName !== ticketName) {
    throw new MoveHeaderRefusedError(
      'FORBIDDEN',
      `the ticket is for ${ticketName}, not ${headerName}`,
    );
  }
}
