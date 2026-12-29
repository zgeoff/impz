import { lazy } from 'gunshi';
import { auditCommand } from '../commands/audit-command';
import { authCommand } from '../commands/auth-command';
import { backupsCommand } from '../commands/backups-command';
import { benchCommand } from '../commands/bench-command';
import { servicesCommand } from '../commands/build-service-def';
import { checkpointsCommand } from '../commands/checkpoints-command';
import { cpCommand } from '../commands/cp-command';
import { createCommand } from '../commands/create-command';
import { eventsCommand } from '../commands/events-command';
import { explainCommand } from '../commands/explain-command';
import { exposeCommand, unexposeCommand } from '../commands/expose-command';
import { getCommand } from '../commands/get-command';
import { grantsCommand } from '../commands/grants-command';
import { holdCommand } from '../commands/hold-command';
import { hostsCommand, loginCommand } from '../commands/hosts-command';
import { identityCommand } from '../commands/identity-command';
import { imagesCommand, templatesCommand } from '../commands/images-command';
import { infoCommand } from '../commands/info-command';
import {
  consoleCommand,
  execCommand,
  forkCommand,
  listCommand,
  policyCommand,
  removeCommand,
  sleepCommand,
  startCommand,
  stopCommand,
  urlCommand,
  wakeCommand,
} from '../commands/list-command';
import { mcpCommand } from '../commands/mcp-command';
import { moveCommand } from '../commands/move-command';
import { networksCommand } from '../commands/networks-command';
import { operationsCommand } from '../commands/operations-command';
import { proxyCommand } from '../commands/proxy-command';
import { secretsCommand } from '../commands/secrets-command';
import { sessionsCommand } from '../commands/sessions-command';
import { setPolicyCommand } from '../commands/set-policy-command';
import { systemCommand } from '../commands/system-command';
import { tokensCommand } from '../commands/tokens-command';
import { topCommand } from '../commands/top-command';
import { updateCommand } from '../commands/update-command';
import { defineGroup } from './define-command';

// `completion` walks this tree, so it loads lazily: a static import would be
// a cycle
export const subCommands = {
  create: createCommand,
  list: listCommand,
  get: getCommand,
  start: startCommand,
  stop: stopCommand,
  sleep: sleepCommand,
  wake: wakeCommand,
  hold: holdCommand,
  update: updateCommand,
  fork: forkCommand,
  move: moveCommand,
  remove: removeCommand,
  exec: execCommand,
  console: consoleCommand,
  cp: cpCommand,
  proxy: proxyCommand,
  url: urlCommand,
  expose: exposeCommand,
  unexpose: unexposeCommand,
  policy: policyCommand,
  'set-policy': setPolicyCommand,
  explain: explainCommand,
  top: topCommand,
  sessions: sessionsCommand,
  services: servicesCommand,
  checkpoints: checkpointsCommand,
  grants: grantsCommand,
  images: imagesCommand,
  templates: templatesCommand,
  networks: networksCommand,
  secrets: secretsCommand,
  tokens: tokensCommand,
  auth: authCommand,
  identity: identityCommand,
  audit: auditCommand,
  login: loginCommand,
  hosts: hostsCommand,
  system: systemCommand,
  backups: backupsCommand,
  operations: operationsCommand,
  info: infoCommand,
  events: eventsCommand,
  bench: benchCommand,
  mcp: mcpCommand,
  completion: lazy(
    async () => {
      const completion = await import('../commands/completion-command');

      return completion.completionCommand;
    },
    {
      name: 'completion',
      description: 'Print the shell completion script (bash, zsh or fish)',
    },
  ),
};

export const mainCommand = defineGroup({
  name: 'impz',
  description: 'Persistent Linux microVMs that sleep when idle and wake on request',
  subCommands,
});
