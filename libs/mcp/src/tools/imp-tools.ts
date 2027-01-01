import {
  ImpCreateInputSchema,
  ImpRefSchema,
  ImpStateSchema,
  LabelsSchema,
  NameSchema,
  ProjectNameSchema,
  formatImpRef,
  pickServiceAddresses,
} from '@impz/api';
import { requireFeatures } from '@impz/client';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { CALL_WAIT_SECONDS } from './constants';
import { defineTool } from './define-tool';
import type { Tool, ToolContext } from './define-tool';
import { PageInput, formatPage } from './format-page';
import { formatPending } from './format-pending';
import { runSleep } from './run-sleep';
import { waitForChange } from './wait-for-change';
import { waitInTime } from './wait-in-time';

export const ImpNameInput = ImpRefSchema.describe(
  'The reference from imp_list, such as orchard or tools/build.',
);

const Detail = z.enum(['resources', 'network', 'configuration']);
const NameOnly = z.strictObject({ imp: ImpNameInput });

const CreateProject = ProjectNameSchema.optional().describe(
  "The project the imp sits in: 3 to 30 lowercase letters, digits or hyphens, with no leading, trailing or doubled hyphen, such as 'shop'. The imp's name must then be 3 or more characters with no '--'. Omit for an imp in no project.",
);

const CreateLabels = buildLabelsInput(
  "Labels on the imp, as an object of text pairs such as {\"tier\": \"web\"}. A key and a value are each 1 to 63 of a-z, 0-9, '-', '_' and '.'; at most 32 labels. Omit for none.",
);

const ForkProject = ProjectNameSchema.optional().describe(
  "The fork's project, such as 'shop'; the source's project when omitted. The fork's name must then be 3 or more characters with no '--'.",
);

const ForkLabels = buildLabelsInput(
  'The fork\'s labels, as an object of text pairs such as {"tier": "web"}; they replace the source\'s labels. Omit to keep the source\'s labels.',
);

// The API's schema refuses an own `__proto__` key, which a plain record parse would drop and so
// turn into an empty set. It has no JSON form of its own, so the meta gives the form that the
// tool's schema shows.
function buildLabelsInput(description: string) {
  return LabelsSchema.optional().meta({
    type: 'object',
    additionalProperties: { type: 'string' },
    description,
  });
}

// No tool takes a host path, such as an image build's context directory:
// every path a tool takes stays in the guest.
export const IMP_TOOLS: readonly Tool[] = [
  defineTool({
    name: 'imp_list',
    scope: 'read',
    description:
      'Lists the reference, state, image and memory of up to 20 imps. Use it to find a computer you can reuse. For addresses and details about one imp, use imp_inspect.',
    input: z.strictObject({
      ...PageInput,
      name: z.string().optional().describe('Part of the name, such as build. Omit for all names.'),
      project: ProjectNameSchema.optional().describe(
        'Project name, such as tools. Omit for all projects and ungrouped imps.',
      ),
      state: ImpStateSchema.optional().describe(
        'Only show imps in this state. Omit for all states.',
      ),
    }),
    annotations: { title: 'List imps', readOnlyHint: true, openWorldHint: false },
    run: async (input, context) => {
      const all = await context.client.imps.list();

      const imps = all.filter(
        (imp) =>
          context.guard.isListed({ id: imp.id, project: imp.project ?? null, name: imp.name }) &&
          (input.state === undefined || imp.state === input.state) &&
          (input.project === undefined || imp.project === input.project) &&
          imp.name.includes(input.name ?? ''),
      );

      return {
        text: formatPage(imps, input.cursor, (imp) => {
          const ref = formatImpRef(imp);

          return [
            context.guard.isAllowed(ref) ? ref : imp.id,
            imp.state,
            imp.image,
            `${imp.memoryMib} MiB`,
          ].join('  ');
        }),
      };
    },
  }),
  defineTool({
    name: 'imp_create',
    scope: 'manage',
    cancellable: false,
    description:
      'Creates a persistent Linux computer and returns its reference, state and URL. Use it for a fresh environment. To copy an existing computer use imp_fork. A creation that takes over 50 seconds returns pending and an operation ID for operation_wait. Cancelling a call leaves a creation in progress, so check imp_list before retrying.',
    input: z.strictObject({
      name: ImpCreateInputSchema.shape.name.describe(
        'Name such as orchard. Start with a lowercase letter, then up to 30 lowercase letters, digits or hyphens. Omit for an assigned name.',
      ),
      project: CreateProject,
      labels: CreateLabels,
      image: ImpCreateInputSchema.shape.image.describe(
        "The image to boot, such as alpine from imp_list_images; impd's default when omitted",
      ),
      vcpus: ImpCreateInputSchema.shape.vcpus.describe(
        "Virtual CPUs, such as 2; impd's default when omitted",
      ),
      memoryMib: ImpCreateInputSchema.shape.memoryMib.describe(
        "Guest memory in MiB, such as 512; impd's default when omitted",
      ),
      httpPort: ImpCreateInputSchema.shape.httpPort.describe(
        'Guest HTTP port, such as 3000. Omit for 8080.',
      ),
    }),
    annotations: {
      title: 'Create an imp',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: async (input, context) => {
      await requirePlacementFeature(context, input, 'make a plain imp without them');

      const name = input.name ?? context.guard.pickNewName();

      if (name !== null) {
        context.guard.require(formatImpRef({ project: input.project, name }));
      }

      const begun = await context.client.imps.create({
        ...input,
        ...(name !== null && { name }),
      });

      invariant(begun.operationID !== null, 'a create stores its operation');

      const text = await waitForChange(context, {
        operationID: begun.operationID,
        doing: 'creating the imp',
      });

      return { text };
    },
  }),
  defineTool({
    name: 'imp_destroy',
    scope: 'manage',
    description:
      'Permanently deletes an imp, its disk and its checkpoints and confirms the name. Use it when you have finished with the computer. To keep its files and free memory use imp_sleep. Independent forks survive. A removal that takes over 50 seconds returns pending and an operation ID for operation_wait.',
    input: NameOnly,
    annotations: {
      title: 'Destroy an imp',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      // a removal has no result of its own, so its end stands for one
      const removeImp = async () => {
        const changed = await context.client.imps.remove({
          name: input.imp,
          waitSeconds: CALL_WAIT_SECONDS,
        });

        return { ...changed, result: changed.state === 'succeeded' ? true : null };
      };

      const removed = await waitInTime(context, removeImp(), () => Promise.resolve(true));

      if (removed.kind === 'pending') {
        return {
          text: formatPending({
            operationID: removed.operationID,
            doing: `destroying ${input.imp}`,
            check: 'Call imp_list to see when it is gone.',
          }),
        };
      }

      return { text: `Destroyed ${input.imp}.` };
    },
  }),
  defineTool({
    name: 'imp_sleep',
    scope: 'exec',
    description:
      'Saves a running computer to disk and returns its state. Use it to release RAM while keeping your processes. The next command, file operation or HTTP request wakes it automatically. A save that takes over 50 seconds returns pending and an operation ID for operation_wait.',
    input: NameOnly,
    annotations: {
      title: 'Sleep an imp',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const text = await runSleep(context, input.imp);

      return { text };
    },
  }),
  defineTool({
    name: 'imp_inspect',
    scope: 'read',
    description:
      'Shows one computer’s state, image, capacity and HTTP addresses. Use it to connect to a service or diagnose an error. Use imp_list to find a computer first.',
    input: NameOnly.extend({
      include: z
        .array(Detail)
        .optional()
        .describe('Extra details to show, such as current resource samples. Omit for a summary.'),
    }),
    annotations: { title: 'Inspect an imp', readOnlyHint: true, openWorldHint: false },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const query = { name: input.imp };

      const [imp, urls] = await Promise.all([
        context.client.imps.get(query),
        context.client.imps.url(query),
      ]);

      const rows = [`${input.imp} · ${imp.state} · ${imp.image}`];

      if (imp.error !== undefined) {
        rows.push(imp.error);
      }

      rows.push(
        `${imp.vcpus} CPUs · ${imp.memoryMib} MiB memory · ${imp.diskMib} MiB disk · HTTP port ${imp.httpPort}`,
      );

      for (const address of urls.addresses) {
        if (address.service === null) {
          rows.push(`${address.kind} ${address.url}`);
        }
      }

      for (const address of pickServiceAddresses(urls.addresses)) {
        rows.push(`service ${address.service} ${address.url}`);
      }

      if (urls.missing !== undefined) {
        rows.push(`addresses not read in time: ${urls.missing.join(', ')}`);
      }

      if (input.include?.includes('resources') === true) {
        rows.push(
          JSON.stringify({
            resources: imp.resources,
            diskUsage: imp.diskUsage,
            ramMib: imp.ramMib,
            rssMib: imp.rssMib,
          }),
        );
      }

      if (input.include?.includes('network') === true) {
        rows.push(JSON.stringify({ ip: imp.ip, port: imp.port, public: imp.public }));
      }

      if (input.include?.includes('configuration') === true) {
        rows.push(
          JSON.stringify({
            labels: imp.labels,
            owner: imp.owner,
            createdAt: imp.createdAt,
            lastActiveAt: imp.lastActiveAt,
            maxMemoryMib: imp.maxMemoryMib,
          }),
        );
      }

      return { text: rows.join('\n') };
    },
  }),
  defineTool({
    name: 'imp_fork',
    scope: 'manage',
    cancellable: false,
    description:
      'Copies an imp and returns the new reference, state, URL and what the copy did not get, such as a grant. Use it to try changes independently. For a fresh computer use imp_create. A memory fork interrupts open command connections on the source. Check the original command before retrying because it may still be running. Cancelling the call does not stop the fork. A fork that takes over 50 seconds returns pending and an operation ID for operation_wait.',
    input: z.strictObject({
      source: ImpRefSchema.describe('The reference to copy from imp_list, such as tools/build.'),
      name: NameSchema.optional().describe(
        "The fork's name, such as trial; omit to have one picked",
      ),
      project: ForkProject,
      labels: ForkLabels,
      checkpoint: z
        .string()
        .min(1)
        .optional()
        .describe(
          'A label or ID such as clean from imp_list_checkpoints. Omit for the current disk. Only available in disk mode.',
        ),
      mode: z
        .enum(['disk', 'memory'])
        .default('disk')
        .describe(
          'Omit for disk, which boots fresh from the files. Memory copies running processes too and requires a running source.',
        ),
    }),
    annotations: {
      title: 'Fork an imp',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      if (input.mode === 'memory' && input.checkpoint !== undefined) {
        throw new Error(
          'a memory fork copies a running imp and takes no checkpoint: use disk mode or omit checkpoint',
        );
      }

      await requirePlacementFeature(context, input, 'make the fork without them');

      if (input.mode === 'memory') {
        await requireFeatures(context.client, {
          memoryForks: 'not be asked to make a memory fork',
        });
      }

      context.guard.require(input.source);

      const name = input.name ?? context.guard.pickNewName();

      if (name === null) {
        throw new Error('give the fork a name');
      }

      // The fork sits in the source's project unless the call names another. The call sends the
      // project the guard checked, so a source that moves in between cannot put the fork in a
      // project the guard never saw.
      const source =
        input.project === undefined ? await context.client.imps.get({ name: input.source }) : null;

      const project = input.project ?? source?.project ?? null;

      context.guard.require(formatImpRef({ project, name }));

      const answer = context.client.imps.fork({
        source: input.source,
        name,
        project,
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.checkpoint !== undefined && { checkpoint: input.checkpoint }),
        ...(input.mode === 'memory' && { memory: true }),
        waitSeconds: CALL_WAIT_SECONDS,
      });

      // only the answer to the call says what the fork did not get
      const forked = await waitInTime(context, answer, async (impID, signal) => {
        const imp = await context.client.imps.get({ name: impID }, { signal });

        return { ...imp, left: null };
      });

      if (forked.kind === 'pending') {
        const pending = formatPending({
          operationID: forked.operationID,
          doing: `making ${formatImpRef({ project, name })}`,
          check: 'Call imp_inspect to see its state.',
        });

        return { text: `${pending} The fork may not get every grant of ${input.source}.` };
      }

      const fork = forked.result;
      const rows = [`Forked ${input.source} to ${formatImpRef(fork)} (${fork.state}).`, fork.url];

      if (fork.left === null) {
        rows.push('The fork took too long for impd to say what it did not get, such as a grant.');
      } else if (fork.left.length > 0) {
        const named = fork.left.map((each) => `${each.what} (${each.why})`);

        rows.push(`The fork did not get: ${named.join(', ')}`);
      }

      return { text: rows.join('\n') };
    },
  }),
  defineTool({
    name: 'imp_list_images',
    scope: 'read',
    description:
      'Lists up to 20 boot images with their architecture and aliases. Use it to choose an image for imp_create. To copy a working computer use imp_fork.',
    input: z.strictObject(PageInput),
    annotations: { title: 'List images', readOnlyHint: true, openWorldHint: false },
    run: async (input, context) => {
      const images = await context.client.images.list();

      return {
        text: formatPage(images, input.cursor, (image) =>
          [image.name, image.arch, ...image.aliases].join('  '),
        ),
      };
    },
  }),
];

// An impd from before projects drops a project and labels unread, so it would report a create or
// fork that ignored them as a success.
async function requirePlacementFeature(
  context: Readonly<ToolContext>,
  placement: Readonly<{ project?: string | undefined; labels?: unknown }>,
  outcome: string,
): Promise<void> {
  if (placement.project === undefined && placement.labels === undefined) {
    return;
  }

  await requireFeatures(context.client, { projects: outcome });
}
