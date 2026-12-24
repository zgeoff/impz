export interface TrustSelection {
  // the `--host` value typed on this command line; null when none was typed
  readonly typedHost: string | null;

  // the saved host the CLI resolved the source to; null for IMP_URL or the default URL
  readonly sourceName: string | null;
  readonly targetName: string;
}

// the commands that give one host the other's key
interface TrustSteps {
  readonly trust: string;

  // drops a key held for the other host's issuer, before `trust` can add another
  readonly untrust: string;
}

export interface TrustCommands {
  readonly source: TrustSteps;
  readonly target: TrustSteps;
}

// A pasted source command carries only the `--host` the person typed, so it inherits the same
// environment and config and reaches the source with the same URL and token as this command did.
// The target is reached by its saved name, as the move reaches it.
export function buildTrustCommands(selection: Readonly<TrustSelection>): TrustCommands {
  const sourceImpz = selection.typedHost === null ? 'impz' : `impz --host ${selection.typedHost}`;
  const targetImpz = `impz --host ${selection.targetName}`;
  const sourceTrustName = selection.sourceName ?? '<a name for this host>';
  const sourceLabel = selection.sourceName ?? 'this host';

  return {
    source: {
      trust: `${targetImpz} hosts read-key | ${sourceImpz} hosts trust ${selection.targetName} --key -`,
      untrust: `${sourceImpz} hosts untrust <the name that ${sourceImpz} hosts list-trusted lists for ${selection.targetName}'s issuer>`,
    },
    target: {
      trust: `${sourceImpz} hosts read-key | ${targetImpz} hosts trust ${sourceTrustName} --key -`,
      untrust: `${targetImpz} hosts untrust <the name that ${targetImpz} hosts list-trusted lists for ${sourceLabel}'s issuer>`,
    },
  };
}
