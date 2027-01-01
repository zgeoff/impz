import { waitForOperation } from '@impz/client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import invariant from 'tiny-invariant';
import { Button } from '../button/button';
import { ErrorText } from '../error-text/error-text';
import styles from '../forms/form.module.css';
import { readInteger, readText } from '../forms/read-text';
import { useImpd } from '../impd/impd';
import { useRefresh } from '../impd/use-refresh';
import { Modal } from '../modal/modal';

interface CreateImpDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

interface CreateAttempt {
  readonly input: ReturnType<typeof readCreateInput>;
  readonly controller: AbortController;

  // null until impd has answered the create
  operationID: string | null;
}

const RETRY_MS = 2000;

export function CreateImpDialog(props: CreateImpDialogProps) {
  const impd = useImpd();
  const refresh = useRefresh();
  const images = useQuery({ ...impd.query.images.list.queryOptions(), enabled: props.open });
  const current = useRef<CreateAttempt | null>(null);

  const create = useMutation({
    mutationFn: async (attempt: CreateAttempt) => {
      const signal = attempt.controller.signal;

      signal.throwIfAborted();

      if (attempt.operationID === null) {
        const begun = await impd.client.imps.create(attempt.input, { signal });

        attempt.operationID = begun.operationID;
      }

      invariant(attempt.operationID !== null, 'a create stores its operation');

      await waitForOperation(impd.client, attempt.operationID, { signal });
    },

    // fetch throws a TypeError when no answer came; for a day after a create has ended, its retry
    // key finds it again
    retry: (_failures, error) => error instanceof TypeError,
    retryDelay: RETRY_MS,
    onSuccess: async (_data, attempt) => {
      await refresh();

      if (!attempt.controller.signal.aborted) {
        props.onOpenChange(false);
      }
    },
  });

  useEffect(
    () => () => {
      current.current?.controller.abort();
    },
    [],
  );

  const close = () => {
    current.current?.controller.abort();
    create.reset();
    props.onOpenChange(false);
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={(open) => {
        if (open) {
          props.onOpenChange(true);
        } else {
          close();
        }
      }}
      title="New imp"
      description="Blank fields take impd's defaults."
    >
      <form
        className={styles['form']}
        onSubmit={(event) => {
          event.preventDefault();

          const attempt = {
            input: readCreateInput(new FormData(event.currentTarget)),
            controller: new AbortController(),
            operationID: null,
          };

          current.current = attempt;

          create.mutate(attempt);
        }}
      >
        <label className={styles['field']}>
          Name
          <input name="name" placeholder="a random name" autoComplete="off" />
        </label>
        <label className={styles['field']}>
          Image
          <select name="image" defaultValue="">
            <option value="">default</option>
            {images.data?.map((image) => (
              <option key={image.id} value={image.name}>
                {image.name}
              </option>
            ))}
          </select>
        </label>
        <div className={styles['row']}>
          <label className={styles['field']}>
            Memory (MiB)
            <input name="memoryMib" type="number" min={128} step={128} />
          </label>
          <label className={styles['field']}>
            vCPUs
            <input name="vcpus" type="number" min={1} max={32} />
          </label>
          <label className={styles['field']}>
            HTTP port
            <input name="httpPort" type="number" min={1} max={65_535} placeholder="8080" />
          </label>
        </div>
        <ErrorText error={create.error} />
        {create.isPending && create.failureCount > 0 && (
          <output>The connection to impd broke. This page asks again until it answers.</output>
        )}
        <div className={styles['actions']}>
          <Button onClick={close}>Cancel</Button>
          <Button tone="primary" type="submit" disabled={create.isPending}>
            {create.isPending ? 'Creating…' : 'Create'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// exactOptionalPropertyTypes refuses an undefined field, so a blank field is
// left out
function readCreateInput(form: FormData) {
  const name = readText(form, 'name');
  const image = readText(form, 'image');
  const memoryMib = readInteger(form, 'memoryMib');
  const vcpus = readInteger(form, 'vcpus');
  const httpPort = readInteger(form, 'httpPort');

  return {
    ...(name !== undefined && { name }),
    ...(image !== undefined && { image }),
    ...(memoryMib !== undefined && { memoryMib }),
    ...(vcpus !== undefined && { vcpus }),
    ...(httpPort !== undefined && { httpPort }),

    // a page on plain http has no crypto.randomUUID
    retryKey: crypto.getRandomValues(new BigUint64Array(2)).join('-'),
  };
}
