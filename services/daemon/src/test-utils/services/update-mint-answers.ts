import type { FakeGitHub } from '@zgeoff/testing/github';
import * as z from 'zod';
import { interceptMints } from './intercept-mints';

const MintedRepoSchema = z.looseObject({ id: z.number(), full_name: z.string() });

const MintAnswerSchema = z.looseObject({
  permissions: z.record(z.string(), z.string()),
  repositories: z.array(MintedRepoSchema).optional(),
});

type MintAnswer = z.infer<typeof MintAnswerSchema>;

// Changes fields of GitHub's answer to each installation token that it grants from now on
export function updateMintAnswers(
  github: Pick<FakeGitHub, 'intercept'>,
  change: (answer: Readonly<MintAnswer>) => Partial<MintAnswer>,
): void {
  interceptMints(github, async (granted) => {
    const body: unknown = await granted.json();

    const answer = MintAnswerSchema.parse(body);

    return Response.json({ ...answer, ...change(answer) }, { status: granted.status });
  });
}
