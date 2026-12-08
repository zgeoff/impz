interface ClaimFacts {
  // the boot ID that the guest had when its agent first answered; null when the agent reported none
  readonly seenBootId: string | null;
  readonly answeredBootId: string;

  // the boot ID that a ping reports after the answer
  readonly pingedBootId: string | undefined;
}

export type ClaimOutcome =
  | { readonly kind: 'claimed'; readonly bootId: string }
  | { readonly kind: 'wrong-guest'; readonly detail: string };

// What a reidentify answer and the ping after it make of a claim. An answer with no boot ID names
// no guest, a guest that kept its boot ID took no new identity, and one that pings with another
// boot ID than it answered is not the guest that answered.
export function pickClaimOutcome(facts: Readonly<ClaimFacts>): ClaimOutcome {
  if (facts.answeredBootId === '') {
    return { kind: 'wrong-guest', detail: 'the agent answered the new identity with no boot ID' };
  }

  if (facts.seenBootId !== null && facts.answeredBootId === facts.seenBootId) {
    return {
      kind: 'wrong-guest',
      detail: `the agent kept boot ID ${facts.seenBootId} after the new identity`,
    };
  }

  if (facts.pingedBootId !== facts.answeredBootId) {
    return {
      kind: 'wrong-guest',
      detail: `the agent answered boot ID ${facts.answeredBootId} and then pinged ${facts.pingedBootId ?? 'no boot ID'}`,
    };
  }

  return { kind: 'claimed', bootId: facts.answeredBootId };
}
