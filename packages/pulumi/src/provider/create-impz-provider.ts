import type { ImpClient } from '@impz/client';
import type { Provider } from '@pulumi/pulumi/provider';
import { grantHandler } from '../grant/grant-handler';
import { secretHandler } from '../secret/secret-handler';
import { tokenHandler } from '../token/token-handler';
import type { ResourceHandler } from '../types';
import { parseProps } from '../values';
import { configureImpd } from './configure-impd';
import type { ImpzEnv } from './configure-impd';
import { parseResourceType } from './parse-resource-type';

interface ImpzProviderOptions {
  readonly version: string;
  readonly schema: string;
  readonly env: ImpzEnv;
}

export type ImpzProvider = Provider &
  Required<
    Pick<Provider, 'configure' | 'check' | 'diff' | 'create' | 'read' | 'update' | 'delete'>
  >;

export function createImpzProvider(options: Readonly<ImpzProviderOptions>): ImpzProvider {
  const configured: { client: ImpClient | null } = { client: null };

  const getClient = (): ImpClient => {
    if (configured.client === null) {
      throw new Error('the impz provider is not configured: set its url and token');
    }

    return configured.client;
  };

  return {
    version: options.version,
    schema: options.schema,
    supportsPreview: true,

    configure: async (inputs) => {
      configured.client = await configureImpd(inputs, options.env);
    },

    check: (urn, olds, news) => {
      const outcome = pickHandler(urn).check(parseProps(olds), parseProps(news));

      return Promise.resolve({ inputs: outcome.inputs, failures: [...outcome.failures] });
    },

    diff: (_id, urn, olds, news) => {
      const diff = pickHandler(urn).diff(parseProps(olds), parseProps(news));

      return Promise.resolve({
        changes: diff.changes,
        replaces: [...diff.replaces],
        deleteBeforeReplace: true,
      });
    },

    create: (urn, inputs, isPreview = false) =>
      pickHandler(urn).create(getClient(), parseProps(inputs), isPreview),

    read: async (id, urn, props) => {
      const state = await pickHandler(urn).read(getClient(), id, parseProps(props));

      return state === null ? { id: '', props: {} } : state;
    },

    update: (id, urn, olds, news, isPreview = false) =>
      pickHandler(urn).update(getClient(), {
        id,
        olds: parseProps(olds),
        news: parseProps(news),
        isPreview,
      }),

    delete: (id, urn, props) => pickHandler(urn).remove(getClient(), id, parseProps(props)),
  };
}

const HANDLERS = new Map<string, ResourceHandler>([
  ['impz:index:Token', tokenHandler],
  ['impz:index:Secret', secretHandler],
  ['impz:index:Grant', grantHandler],
]);

function pickHandler(urn: string): ResourceHandler {
  const handler = HANDLERS.get(parseResourceType(urn));

  if (handler === undefined) {
    throw new Error(`the impz provider has no resource ${parseResourceType(urn)}`);
  }

  return handler;
}
