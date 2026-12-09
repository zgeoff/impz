import * as z from 'zod';

// what oRPC puts in a BAD_REQUEST's data when the input fails its schema
const PathKeySchema = z.union([z.string(), z.number(), z.object({ key: z.unknown() })]);

const BranchIssueSchema = z.object({
  code: z.string().optional(),
  message: z.string(),
  path: z.array(PathKeySchema).optional(),
});

// a union reports only "Invalid input", and keeps what each of its members refused in `errors`
const IssueSchema = BranchIssueSchema.extend({
  errors: z.array(z.array(BranchIssueSchema)).optional(),
});

const ValidationDataSchema = z.object({ issues: z.array(IssueSchema) });

// Lists the issues in the data of a BAD_REQUEST as ` (path: message; …)`, or gives an empty string
// when the data holds none.
export function formatValidationIssues(data: unknown): string {
  const validation = ValidationDataSchema.safeParse(data);

  if (!validation.success) {
    return '';
  }

  const issues = validation.data.issues.flatMap(expandUnionIssue).map((issue) => {
    const path = (issue.path ?? [])
      .map((key) => (typeof key === 'object' ? String(key.key) : String(key)))
      .join('.');

    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });

  return ` (${issues.join('; ')})`;
}

// A union of inputs refuses a field that none of its members defines with one issue that names
// nothing, so name the field from the members' own issues, each key once.
function expandUnionIssue(issue: z.infer<typeof IssueSchema>): z.infer<typeof BranchIssueSchema>[] {
  const unrecognized = (issue.errors ?? [])
    .flat()
    .filter((branch) => branch.code === 'unrecognized_keys');

  const distinct = [...new Map(unrecognized.map((branch) => [branch.message, branch])).values()];

  return distinct.length > 0 ? distinct : [issue];
}
