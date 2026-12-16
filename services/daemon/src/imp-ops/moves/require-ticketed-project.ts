import { MoveHeaderRefusedError } from './move-header-refused-error';

// A ticket is for one project: the stream's header must name the project the ticket was issued for,
// or none when the ticket names none.
export function requireTicketedProject(
  ticketProject: string | null,
  headerProject: string | null,
): void {
  if (headerProject !== ticketProject) {
    throw new MoveHeaderRefusedError(
      'FORBIDDEN',
      `the ticket is for ${describeProject(ticketProject)}, not ${describeProject(headerProject)}`,
    );
  }
}

function describeProject(project: string | null): string {
  return project === null ? 'an imp with no project' : `project ${project}`;
}
