import type { GrantScope } from '@impz/api';
import type { InstallationTokenCache } from '../../network/broker/secrets/create-installation-tokens';
import type {
  InstallationSecret,
  MintFailure,
  MintedToken,
} from '../../network/broker/secrets/installation-tokens';

interface FakeRead {
  readonly impId: string;
  readonly secret: string;
  readonly scope: GrantScope;
}

// An installation token cache that answers from a queue, with no GitHub behind it: each read takes
// the next queued answer, and the last one stays for every read after it.
export function buildFakeInstallationTokens(answers: readonly (MintedToken | MintFailure)[]) {
  const reads: FakeRead[] = [];
  const rejections: string[] = [];
  const dropped: string[] = [];
  const droppedSecrets: string[] = [];
  const records: { secret: string; outcome: MintedToken | MintFailure }[] = [];
  let next = 0;

  const tokens: InstallationTokenCache = {
    read: (impId, secret: Readonly<InstallationSecret>, scope) => {
      reads.push({ impId, secret: secret.name, scope });

      const answer = answers[Math.min(next, answers.length - 1)];

      next += 1;

      return Promise.resolve(answer ?? buildFakeFailure());
    },
    drop: (_impId, _secret, _scope, value) => {
      dropped.push(value);
    },
    reject: (_impId, _secret, _scope, rejection) => {
      rejections.push(rejection.token);

      return Promise.resolve(rejection.canRetry);
    },
    test: () => Promise.resolve(answers[0] ?? buildFakeFailure()),
    record: (secret, outcome) => {
      records.push({ secret: secret.name, outcome });

      return Promise.resolve();
    },
    dropSecret: (name) => {
      droppedSecrets.push(name);
    },
    dropSuperseded: () => {},
    prune: () => {},
  };

  return { tokens, reads, rejections, dropped, droppedSecrets, records };
}

function buildFakeFailure(): MintFailure {
  return { kind: 'failed', status: null, message: 'no answer queued', error: 'no answer queued' };
}
