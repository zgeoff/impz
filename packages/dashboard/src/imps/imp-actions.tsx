import { formatImpRef } from '@impz/client';
import type { Imp } from '@impz/client';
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

const ACTIONS_BY_STATE: Readonly<Record<Imp['state'], readonly LifecycleAction[]>> = {
  running: ['sleep', 'stop'],
  sleeping: ['wake', 'stop'],
  stopped: ['start'],
  error: ['restart', 'stop'],
  creating: [],
};

const RUN_ACTION: Readonly<
  Record<LifecycleAction, (client: Impd['client'], id: string) => Promise<Imp>>
> = {
  sleep: (client, id) => client.imps.sleep({ name: id }),
  wake: (client, id) => client.imps.wake({ name: id }),
  restart: (client, id) => client.imps.wake({ name: id, restartError: true }),
  start: (client, id) => client.imps.start({ name: id }),
  stop: (client, id) => client.imps.stop({ name: id }),
};

export function ImpActions(props: ImpActionsProps) {
  const impd = useImpd();
  const refresh = useRefresh();
  const navigate = useNavigate();
  const [confirmDestroy, setConfirmDestroy] = useState(false);
  const id = props.imp.id;

  const lifecycle = useMutation({
    mutationFn: (action: LifecycleAction) => RUN_ACTION[action](impd.client, id),
    onSettled: refresh,
  });

  const buttons = ACTIONS_BY_STATE[props.imp.state].map((action) => (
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
      {props.imp.state !== 'creating' && (
        <Link className={styles['link']} to="/imps/$id/console" params={{ id }}>
          Console
        </Link>
      )}
      <Button
        tone="danger"
        disabled={lifecycle.isPending}
        onClick={() => {
          setConfirmDestroy(true);
        }}
      >
        Destroy
      </Button>
      <ErrorText error={lifecycle.error} />
      <ConfirmDialog
        open={confirmDestroy}
        onOpenChange={setConfirmDestroy}
        title={`Destroy ${formatImpRef(props.imp)}?`}
        description="Its disk, memory and checkpoints are deleted. This cannot be undone."
        confirmLabel="Destroy"
        onConfirm={async () => {
          await impd.client.imps.destroy({ name: id });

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
