import {
  ImpCreateInputSchema,
  ImpRefSchema,
  LabelsSchema,
  NameSchema,
  ProjectNameSchema,
  formatImpRef,
} from '@impz/api';
import { requireFeatures } from '@impz/client';
import * as z from 'zod';
import { defineTool } from './define-tool';
import type { Tool, ToolContext } from './define-tool';

export const ImpNameInput = ImpRefSchema.describe(
  'The imp: its name, project/name or ID, from imp_list',
);

const NameOnly = z.strictObject({ name: ImpNameInput });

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
      'List the imps this server may touch: name, state (running, sleeping, stopped, error), image, memory and URL. A sleeping or stopped imp wakes or boots by itself on the next exec, file or HTTP request.',
    input: z.strictObject({}),
    annotations: { title: 'List imps', readOnlyHint: true, openWorldHint: false },
    run: async (_input, context) => {
      const imps = await context.client.imps.list();

      return {
        data: {
          imps: imps.filter((imp) =>
            context.guard.isListed({ id: imp.id, project: imp.project ?? null, name: imp.name }),
          ),
        },
      };
    },
  }),
  defineTool({
    name: 'imp_create',
    scope: 'manage',
    cancellable: false,
    description:
      'Create an imp, a persistent Linux microVM, and boot it, and return the imp. Use it when you need a new machine; to copy an existing imp with its disk, use imp_fork. Its disk survives sleeps and restarts until imp_destroy. Without a name, the server picks one inside its guard. Put the imp in a project to group it with others and to serve it at name--project; a token limited by name patterns cannot create in a project, and it cannot reach one afterwards. A cancel does not stop the create, and its result still comes back.',
    input: z.strictObject({
      name: ImpCreateInputSchema.shape.name.describe(
        "The new imp's name: a lowercase letter, then up to 30 lowercase letters, digits or hyphens. Omit to have one picked.",
      ),
      project: CreateProject,
      labels: CreateLabels,
      image: ImpCreateInputSchema.shape.image.describe(
        "The image to boot, from imp_image_list; impd's default when omitted",
      ),
      vcpus: ImpCreateInputSchema.shape.vcpus.describe("Virtual CPUs; impd's default when omitted"),
      memoryMib: ImpCreateInputSchema.shape.memoryMib.describe(
        "Guest memory in MiB; impd's default when omitted",
      ),
      httpPort: ImpCreateInputSchema.shape.httpPort.describe(
        "The guest port the imp's URL forwards HTTP to (default 8080)",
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

      const imp = await context.client.imps.create({
        ...input,
        ...(name !== null && { name }),
      });

      return { data: { imp } };
    },
  }),
  defineTool({
    name: 'imp_destroy',
    scope: 'manage',
    description:
      'Destroy an imp: its VM, its disk and its checkpoints are deleted for good. Forks of it are separate imps and stay.',
    input: NameOnly,
    annotations: {
      title: 'Destroy an imp',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.name);

      await context.client.imps.destroy({ name: input.name });

      return { data: { destroyed: input.name } };
    },
  }),
  defineTool({
    name: 'imp_sleep',
    scope: 'exec',
    description:
      'Put a running imp to sleep: its memory goes to disk and it frees its RAM. The next exec, file or HTTP request wakes it where it left off, in about 100 ms.',
    input: NameOnly,
    annotations: {
      title: 'Sleep an imp',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.name);

      const imp = await context.client.imps.sleep({ name: input.name });

      return { data: { imp } };
    },
  }),
  defineTool({
    name: 'imp_url',
    scope: 'read',
    description:
      "The imp's HTTP URLs: `local` on the imp host, `https` when impd has a domain, and `tailnet` when impd is on a tailnet. A request wakes a sleeping imp and goes to its httpPort.",
    input: NameOnly,
    annotations: { title: 'Get URLs', readOnlyHint: true, openWorldHint: false },
    run: async (input, context) => {
      context.guard.require(input.name);

      const urls = await context.client.imps.url({ name: input.name });

      return { data: urls };
    },
  }),
  defineTool({
    name: 'imp_fork',
    scope: 'manage',
    cancellable: false,
    description:
      "Create a new imp from another imp, and return it. A plain fork copies the disk, now or as it was at one of the source's checkpoints, and boots fresh: it has the files, not the running processes. A memory fork (memory: true) copies a running imp: the fork wakes with its processes running and a new identity, and the source's open exec streams end. A command that ignores the hangup may keep running on the source, so before you rerun a command whose stream ended, check on the source whether the original is still running or has already done its work, because a rerun can repeat side effects that cannot be undone. A memory fork takes no checkpoint, so it cannot be combined with checkpoint. Use a plain fork to try two approaches from the same files, and a memory fork to try two approaches from the same live state. To start from an image instead, use imp_create. A memory fork is refused with INVALID_STATE when the source is not running (start or wake it first, or fork its disk instead), with AGENT_OUTDATED when the source's agent is too old (fork its disk, or ask the operator to update the agent), and with PRECONDITION_FAILED when the host has memory forks off (fork its disk). The fork sits in the source's project with the source's labels, unless you name others. A token limited to some imps gives the fork only the source's secret grants it could make itself; grantsNotCopied names each grant the fork did not get, and grantsError says why it got none. A cancel does not stop the fork, and its result still comes back.",
    input: z.strictObject({
      source: ImpRefSchema.describe('The imp to fork: its name, project/name or ID, from imp_list'),
      name: NameSchema.optional().describe("The fork's name; omit to have one picked"),
      project: ForkProject,
      labels: ForkLabels,
      checkpoint: z
        .string()
        .min(1)
        .optional()
        .describe(
          "A checkpoint id or label of the source, from imp_checkpoint_list; the source's disk now when omitted. Not allowed with memory: true",
        ),
      memory: z
        .boolean()
        .default(false)
        .describe(
          'true copies the running imp with its memory, so the fork wakes with its processes running; false (the default) boots the fork fresh from the disk',
        ),
    }),
    annotations: {
      title: 'Fork an imp',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      if (input.memory && input.checkpoint !== undefined) {
        throw new Error(
          'a memory fork copies a running imp and takes no checkpoint: drop memory, or drop checkpoint',
        );
      }

      await requirePlacementFeature(context, input, 'make the fork without them');

      if (input.memory) {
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

      const { grantsNotCopied, grantsError, ...imp } = await context.client.imps.fork({
        source: input.source,
        name,
        project,
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.checkpoint !== undefined && { checkpoint: input.checkpoint }),
        ...(input.memory && { memory: true }),
      });

      // An older impd sends no grant report, so the fields stay out rather
      // than empty: an empty list would claim nothing was skipped.
      return {
        data: {
          imp,
          ...(grantsNotCopied !== undefined && { grantsNotCopied }),
          ...(grantsError !== undefined && { grantsError }),
        },
      };
    },
  }),
  defineTool({
    name: 'imp_image_list',
    scope: 'read',
    description: 'List the images an imp can boot from, for imp_create.',
    input: z.strictObject({}),
    annotations: { title: 'List images', readOnlyHint: true, openWorldHint: false },
    run: async (_input, context) => {
      const images = await context.client.images.list();

      return { data: { images } };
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
