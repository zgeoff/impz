// Ends a request that was never sent on, because its guest left first. Nobody reads the answer, and
// no audit row is written.
export function buildGuestGoneAnswer(): Response {
  return new Response('the guest left before its request was sent\n', { status: 499 });
}
