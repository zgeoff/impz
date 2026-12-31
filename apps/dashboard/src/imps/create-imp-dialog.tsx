import { waitForOperation } from '@impz/client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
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

interface CreateRequest {
  readonly input: ReturnType<typeof readCreateInput>;
  readonly signal: AbortSignal;
}

const RETRY_MS = 2000;

export function CreateImpDialog(props: CreateImpDialogProps) {
  const impd = useImpd();
  const refresh = useRefresh();
  const images = useQuery({ ...impd.query.images.list.queryOptions(), enabled: props.open });
  const attempt = useRef<AbortController | null>(null);

  const create = useMutation({
    mutationFn: async (request: CreateRequest) => {
      request.signal.throwIfAborted();

      const operation = await impd.client.imps.create(request.input, { signal: request.signal });

      await waitForOperation(impd.client, operation.id, { signal: request.signal });
    },

    // fetch throws a TypeError when no answer came; the same retry key finds the same create
    retry: (_failures, error) => error instanceof TypeError,
    retryDelay: RETRY_MS,
    onSuccess: async () => {
      await refresh();

      props.onOpenChange(false);
    },
  });

  // a closed dialog must not send a create that never reached impd
  const close = () => {
    attempt.current?.abort();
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

          const controller = new AbortController();

          attempt.current = controller;

          create.mutate({
            input: readCreateInput(new FormData(event.currentTarget)),
            signal: controller.signal,
          });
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
