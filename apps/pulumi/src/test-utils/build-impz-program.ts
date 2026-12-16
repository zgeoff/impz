interface ImpzProgramOptions {
  readonly url: string;
  readonly token: string;

  // the program's resources, which pass `opts` to use the explicit provider named `host`
  readonly body: string;
}

// The source of a Bun program that configures the provider with impd's URL and a token, as an
// operator's program does, and then declares its resources.
export function buildImpzProgram(options: ImpzProgramOptions): string {
  return `import * as pulumi from '@pulumi/pulumi';
import * as impz from '@impz/pulumi';

const host = new impz.Provider('host', {
  url: ${JSON.stringify(options.url)},
  token: pulumi.secret(${JSON.stringify(options.token)}),
});
const opts = { provider: host };

${options.body}
`;
}
