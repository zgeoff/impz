import { formatImpRef } from '@impz/client';
import type { Changed, Imp } from '@impz/client';
import { waitForImpChange } from '@impz/client/internal';
import { useMutation } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { Button } from '../button/button';
import { ErrorText } from '../error-text/error-text';
import type { Impd } from '../impd/impd';
import { useImpd } from '../impd/impd';
import { useRefresh } from '../impd/use-refresh';
import { ConfirmDialog } from '../modal/confirm-dialog';
import styles from './imp-actions.module.css';

interface ImpActionsProps {
  readonly imp: Imp;
  readonly afterDestroy?: '/';
}

type LifecycleAction = 'sleep' | 'wake' | 'restart' | 'start' | 'stop';

const ACTION_LABELS: Readonly<Record<LifecycleAction, string>> = {
  sleep: 'Sleep',
  wake: 'Wake',
  restart: 'Restart',
  start: 'Start',
  stop: 'Stop',
};

const START_BY_STATE: Readonly<Record<Imp['state'], LifecycleAction>> = {
  creating: 'start',
  running: 'start',
  sleeping: 'wake',
  stopped: 'start',
  error: 'restart',
};

// the longest that impd keeps one call waiting for the end of its work
const WAITS = { waitSeconds: 25 } as const;

const RUN_ACTION: Readonly<
  Record<LifecycleAction, (client: Impd['client'], id: string) => Promise<Changed<Imp>>>
> = {
  sleep: (client, id) => client.imps.sleep({ name: id, ...WAITS }),
  wake: (client, id) => client.imps.wake({ name: id, ...WAITS }),
  restart: (client, id) => client.imps.wake({ name: id, restartError: true, ...WAITS }),
  start: (client, id) => client.imps.start({ name: id, ...WAITS }),
  stop: (client, id) => client.imps.stop({ name: id, ...WAITS }),
};

const WANTED_STATE: Readonly<Record<LifecycleAction, Imp['state']>> = {
  sleep: 'sleeping',
  wake: 'running',
  restart: 'running',
  start: 'running',
  stop: 'stopped',
};

export function ImpActions(props: ImpActionsProps) {
  const impd = useImpd();
  const refresh = useRefresh();
  const navigate = useNavigate();
  const [confirmDestroy, setConfirmDestroy] = useState(false);
  const id = props.imp.id;

  const lifecycle = useMutation({
    mutationFn: async (action: LifecycleAction) => {
      const changed = await RUN_ACTION[action](impd.client, id);

      return waitForImpChange(impd.client, changed, { wanted: WANTED_STATE[action] });
    },
    onSettled: refresh,
  });

  const allowed = props.imp.allowedActions ?? [];

  const lifecycleActions = [
    ...(allowed.includes('start') ? [START_BY_STATE[props.imp.state]] : []),
    ...(['sleep', 'stop'] as const).filter((action) => allowed.includes(action)),
  ];

  const buttons = lifecycleActions.map((action) => (
    <Button
      key={action}
      disabled={lifecycle.isPending}
      onClick={() => {
        lifecycle.mutate(action);
      }}
    >
      {ACTION_LABELS[action]}
    </Button>
  ));

  return (
    <div className={styles['actions']}>
      {buttons}
      {allowed.includes('use') && (
        <Link className={styles['link']} to="/imps/$id/console" params={{ id }}>
          Console
        </Link>
      )}
      {allowed.includes('remove') && (
        <Button
          tone="danger"
          disabled={lifecycle.isPending}
          onClick={() => {
            setConfirmDestroy(true);
          }}
        >
          Destroy
        </Button>
      )}
      <ErrorText error={lifecycle.error} />
      <ConfirmDialog
        open={confirmDestroy}
        onOpenChange={setConfirmDestroy}
        title={`Destroy ${formatImpRef(props.imp)}?`}
        description="Its disk, memory and checkpoints are deleted. This cannot be undone."
        confirmLabel="Destroy"
        onConfirm={async () => {
          await impd.client.imps.remove({ name: id });

          // away first, so the page does not ask for the imp it just destroyed
          if (props.afterDestroy !== undefined) {
            await navigate({ to: props.afterDestroy });
          }

          await refresh();
        }}
      />
    </div>
  );
}
