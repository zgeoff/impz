import { expect, test } from 'bun:test';
import { requireTicketedProject } from './require-ticketed-project';

test.each([
  { row: 'both name the same project', ticket: 'shop', header: 'shop' },
  { row: 'neither names a project', ticket: null, header: null },
])('#requireTicketedProject accepts a stream where $row', (row) => {
  expect(() => {
    requireTicketedProject(row.ticket, row.header);
  }).not.toThrow();
});

test.each([
  { row: 'another project', ticket: 'shop', header: 'blog' },
  { row: 'a project the ticket does not name', ticket: null, header: 'blog' },
  { row: 'no project where the ticket names one', ticket: 'shop', header: null },
])('#requireTicketedProject refuses a stream with $row', (row) => {
  expect(() => {
    requireTicketedProject(row.ticket, row.header);
  }).toThrow(/the ticket is for/u);
});
