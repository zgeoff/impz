// For a send that began before moves were signed: it records no host to ask, so its mark stays
// until the operator resumes it with a new ticket and the target's issuer.
export function buildUnsignedSendError(name: string): string {
  return `${name}'s send began before moves were signed, so this host cannot ask the target whether it committed, and the imp stays marked; run impz move ${name} <host> --resume with a new ticket from the target to learn the outcome`;
}
