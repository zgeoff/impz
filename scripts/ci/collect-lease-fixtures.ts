import { Visitor, parseSync } from 'oxc-parser';
import type { MemberExpression } from 'oxc-parser';

const LEASE_METHODS = new Set(['acquire', 'list', 'release', 'renew']);

const LEASE_TABLE = /\bimp_leases\b/iu;

const LEASE_COPY_POLICY = new Set(['countLiveCopyLeases', 'leasesCopyPart']);

const LEASE_FIXTURE = /\b(?:leases|hold|imp_leases|countLiveCopyLeases|leasesCopyPart)\b/iu;

export function collectLeaseFixtures(file: string, source: string): readonly string[] {
  if (!LEASE_FIXTURE.test(source)) {
    return [];
  }

  const fixtures = new Set<string>();

  const visitor = new Visitor({
    Identifier(node) {
      if (LEASE_COPY_POLICY.has(node.name)) {
        fixtures.add(node.name);
      }
    },
    Property(node) {
      const key = node.key;

      if (
        (key.type === 'Identifier' && key.name === 'remainingMs') ||
        (key.type === 'Literal' && key.value === 'remainingMs')
      ) {
        fixtures.add('legacy lease fixture');
      }
    },
    MemberExpression(node) {
      const parent = node.object.type === 'MemberExpression' ? readMember(node.object) : '';
      const member = readMember(node);

      if (parent === 'leases' && LEASE_METHODS.has(member)) {
        fixtures.add(`leases.${member}`);
      }

      if (parent === 'imps' && member === 'hold') {
        fixtures.add('imps.hold');
      }
    },
    ImportDeclaration(node) {
      if (node.source.value.includes('features/leases/')) {
        fixtures.add(node.source.value);
      }
    },
    Literal(node) {
      if (typeof node.value === 'string' && LEASE_TABLE.test(node.value)) {
        fixtures.add('imp_leases');
      }
    },
    TemplateElement(node) {
      if (LEASE_TABLE.test(node.value.raw)) {
        fixtures.add('imp_leases');
      }
    },
  });

  visitor.visit(parseSync(file, source, { preserveParens: false }).program);

  return [...fixtures].toSorted();
}

function readMember(node: MemberExpression): string {
  if (!node.computed && node.property.type === 'Identifier') {
    return node.property.name;
  }

  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value
    : '';
}
