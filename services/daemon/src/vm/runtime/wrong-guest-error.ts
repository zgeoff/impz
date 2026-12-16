// the agent of a woken guest that is not the one of the sleep memory
export class WrongGuestError extends Error {
  override name = 'WrongGuestError';
}
