import { SHARED_ERROR_STATUSES } from './resolve-public-api';
import type { PublicApi } from './resolve-public-api';

interface Branch {
  readonly children: Map<string, Branch | string>;
}

export function renderPublicApi(api: PublicApi): Map<string, string> {
  const files = new Map<string, string>();

  const imports: string[] = [];
  const parts: string[] = [];
  const errors: string[] = [];
  const statuses: string[] = [];

  const claimCodes = new Set(api.parts.flatMap((part) => part.api.claimCodes ?? []));
  const stopCodes = new Set(api.parts.flatMap((part) => part.api.hookCodes?.stop ?? []));

  const claimErrors: string[] = [];
  const stopErrors: string[] = [];
  const flagSchemas: string[] = [];
  const flagGaps: string[] = [];
  const fieldImports: string[] = [];
  const fields: string[] = [];
  const owners: string[] = [];

  for (const [index, part] of api.parts.entries()) {
    const key = JSON.stringify(part.name);
    const partImport = `import { PUBLIC as part${index} } from './${part.name}/public';`;

    imports.push(partImport);
    parts.push(`${key}:part${index}`);

    const names = Object.keys(part.api.impFields ?? {});

    if (names.length > 0) {
      fieldImports.push(partImport);
      fields.push(...names.map((name) => `${name}:part${index}.impFields.${name}`));
    }

    for (const [file, source] of part.files) {
      files.set(`${part.name}/${file}`, source);
    }
  }

  for (const [code, owner] of api.errors) {
    const ref = `${renderOwner(owner)}.errors.${code}`;

    errors.push(`${code}:${ref}`);

    if (claimCodes.has(code)) {
      claimErrors.push(`${code}:partErrors.${code}`);
    }

    if (stopCodes.has(code)) {
      stopErrors.push(`${code}:partErrors.${code}`);
    }

    statuses.push(`${code}:${ref}.status`);
  }

  for (const [code, status] of SHARED_ERROR_STATUSES) {
    errors.push(`${code}:{message:${JSON.stringify(code)}}`);

    if (status !== null) {
      statuses.push(`${code}:${status}`);
    }
  }

  for (const [flag, owner] of api.flags) {
    flagSchemas.push(`${flag}:z.boolean().optional()`);
    flagGaps.push(`${flag}:${renderOwner(owner)}.flags.${flag}`);
  }

  const root: Branch = { children: new Map() };
  let wholeImp = false;
  let hasErrors = false;

  for (const item of api.procedures) {
    const path = item.path;
    const owner = item.owner;
    const declaration = item.declaration;
    const codes = item.errors;

    owners.push(`${JSON.stringify(path)}:${JSON.stringify(owner)}`);

    const ref = `${renderOwner(owner)}.procedures.${path}`;
    const output = declaration.output === 'imp' ? 'ImpSchema' : `${ref}.output`;

    wholeImp ||= declaration.output === 'imp';
    hasErrors ||= codes.length > 0;

    const map = codes.map((code) => `${code}:IMP_ERRORS.${code}`);
    let branch = root;
    const segments = path.split('.');

    for (const key of segments.slice(0, -1)) {
      const child: Branch | string = branch.children.get(key) ?? { children: new Map() };

      if (typeof child === 'string') {
        throw new TypeError(`Duplicate procedure: ${path}`);
      }

      branch.children.set(key, child);

      branch = child;
    }

    branch.children.set(
      segments.at(-1) ?? '',
      `bindProcedure(${ref},${output},{${map.join(',')}})`,
    );
  }

  files.set(
    'public-parts.ts',
    [
      ...imports,
      ...(imports.length > 0 ? [''] : []),
      `export const publicParts={${parts.join(',')}} as const;`,
      `export const partFlagGaps={${flagGaps.join(',')}} as const;`,
      `export const partErrors={${errors.join(',')}};`,
      `export const partClaimErrors={${claimErrors.join(',')}};`,
      `export const partStopErrors={${stopErrors.join(',')}};`,
      `export const partStatuses={${statuses.join(',')}};`,
      `export const procedureOwners={${owners.join(',')}} as const;`,
    ].join('\n'),
  );

  // The host's info schema takes the parts' flags, and a part's declaration can hold that schema.
  // This module imports no part, so the two never import each other.
  files.set(
    'part-flag-schemas.ts',
    [
      ...(api.flags.size > 0 ? ["import * as z from 'zod';", ''] : []),
      `export const partFlagSchemas={${flagSchemas.join(',')}};`,
    ].join('\n'),
  );

  // The imp schema takes the parts' fields, and a part's declaration can hold the imp schema. This
  // module imports only the parts with fields, so the two never import each other.
  files.set(
    'part-fields.ts',
    [...fieldImports, '', `export const partFields={${fields.join(',')}};`].join('\n'),
  );

  const renderBranch = (branch: Branch, prefix: string): string => {
    const entries: string[] = [];

    if (!prefix || api.branches.has(prefix)) {
      const spread = prefix ? `...legacyCallerContract.${prefix}` : '...legacyCallerContract';

      entries.push(spread);
    }

    for (const [key, value] of branch.children) {
      const path = prefix ? `${prefix}.${key}` : key;

      entries.push(`${key}:${typeof value === 'string' ? value : renderBranch(value, path)}`);
    }

    return `{${entries.join(',')}}`;
  };

  const bindings = [
    ...(api.procedures.length > 0
      ? ["import { bindProcedure } from '../contract/bind-procedure';"]
      : []),
    "import { callerContract as legacyCallerContract } from '../contract/caller-contract';",
    ...(hasErrors ? ["import { IMP_ERRORS } from '../contract/imp-errors';"] : []),
    ...(wholeImp ? ["import { ImpSchema } from '../schemas/imp-schema';"] : []),
    ...(api.procedures.length > 0 ? ["import { publicParts } from './public-parts';"] : []),
  ];

  files.set(
    'caller-contract.ts',
    `${bindings.join('\n')}\n\nexport const callerContract = ${renderBranch(root, '')};`,
  );

  const keys = api.groups.map((key) => JSON.stringify(key)).join('|');
  const groups = api.groups.map((group) => `${group}:rpc.${group}`).join(',');
  const commands = api.parts.some((part) => part.name === 'commands');

  const importsForTicket = commands
    ? "import type { RouterContractClient } from '@orpc/contract';\nimport type { callerContract } from './caller-contract';\n\n"
    : '';

  const ticket = commands
    ? `type CallerClient=RouterContractClient<typeof callerContract>;
       interface TicketSource{readonly rpc:CallerClient;readonly unavailable:null;}
       export function readExecTicket(source:TicketSource):CallerClient['exec']['ticket']|null{
         return source.rpc.exec.ticket;
       }`
    : `interface TicketSource{readonly rpc:unknown;readonly unavailable:null;}
       export function readExecTicket(source:TicketSource):null{return source.unavailable;}`;

  files.set(
    'collect-client-groups.ts',
    `${importsForTicket}type Group = ${keys};\n\nexport function collectClientGroups<T extends Record<Group, unknown>>(rpc:T):Pick<T,Group>{return {${groups}};}\n\n${ticket}`,
  );

  return files;
}

function renderOwner(owner: string): string {
  return owner.includes('-') ? `publicParts[${JSON.stringify(owner)}]` : `publicParts.${owner}`;
}
