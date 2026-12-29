export interface PeerRead {
  readonly signal: AbortSignal;
  readonly end: () => void;
}

// A component a signature covers: a header or a derived component such as `@method`. `isReq`
// marks one that a response takes from the request it answers.
export interface CoveredComponent {
  readonly name: string;
  readonly isReq: boolean;
}

export type SignatureParam = readonly [key: string, value: string | number];

export interface SignatureInput {
  readonly components: readonly CoveredComponent[];
  readonly params: readonly SignatureParam[];

  // the member's value as sent, which the last line of the signature base repeats
  readonly text: string;
}

// The parts of a message that a covered component reads. A request has a method and a target URI,
// a response a status.
export interface SignedMessage {
  readonly method?: string;
  readonly targetUri?: string;
  readonly status?: number;
  readonly headers: Pick<Headers, 'get'>;
}
