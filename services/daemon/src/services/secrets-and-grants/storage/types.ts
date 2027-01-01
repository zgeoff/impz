import type {
  BrokerRule,
  GithubAppConfig,
  GrantFilter,
  GrantScope,
  OAuthConfig,
  SecretKind,
} from '@impz/api';
import type { Rows } from '../generated-tables';
import type { openSecretTables } from './open-secret-tables';

export type SecretTables = ReturnType<typeof openSecretTables>;

// A repo's GitHub ID, by its owner and name in lower case, such as octo-org/widgets, so two
// accounts' repos of one name never share a pin
export interface RepoPin {
  readonly name: string;
  readonly id: number;
}

export type SecretRow = Rows['own']['secrets'];

export type GrantRow = Rows['perImp']['grants'];

export interface NewSecret {
  readonly name: string;
  readonly kind: SecretKind;
  readonly rules: readonly BrokerRule[];
  readonly env?: readonly string[] | undefined;

  readonly oauth?: OAuthConfig | null | undefined;
  readonly githubApp?: GithubAppConfig | null | undefined;

  // written before the row, so a row never names a file that is not there
  readonly valueFile: string;
}

export interface SecretRecord {
  readonly name: string;
  readonly kind: SecretKind;
  readonly rules: readonly BrokerRule[];
  readonly env: readonly string[];

  readonly oauth: OAuthConfig | null;
  readonly githubApp: GithubAppConfig | null;

  readonly generation: string;

  readonly valueFile: string;
  readonly createdAt: Date;
}

export interface GrantedHost {
  readonly impID: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: GrantScope | null;
  readonly host: string;
}

export interface GrantedRule {
  readonly impID: string;
  readonly secretName: string;
  readonly kind: SecretKind;
  readonly rule: BrokerRule;
  readonly env: readonly string[];
  readonly valueFile: string;
  readonly generation: string;
  readonly githubApp: GithubAppConfig | null;

  readonly filter: GrantFilter | null;
  readonly scope: GrantScope | null;
}
