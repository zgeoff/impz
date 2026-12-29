import { Visitor, parseSync } from 'oxc-parser';
import type {
  Argument,
  ArrowFunctionExpression,
  Expression,
  Function as FunctionNode,
  PropertyKey,
} from 'oxc-parser';

const DISK_COLUMN = /\b(?:disk_bytes|disk_grow_pending|disk_changed_at_ms)\b/u;

interface Binding {
  readonly updatesImp: boolean;
  setsDisk: boolean;
}

type FindBinding = (name: string) => Binding | undefined;

export function hasImpDiskUpdate(file: string, source: string): boolean {
  if (!DISK_COLUMN.test(source.toLowerCase())) {
    return false;
  }

  const scopes = [new Map<string, Binding>()];
  const findBinding: FindBinding = (name) => scopes.findLast((scope) => scope.has(name))?.get(name);

  const enterBlock = () => {
    scopes.push(new Map());
  };

  const enterFunction = (fn: FunctionNode | ArrowFunctionExpression) => {
    const scope = new Map<string, Binding>();

    for (const param of fn.params) {
      if (param.type === 'Identifier') {
        scope.set(param.name, { updatesImp: false, setsDisk: false });
      }
    }

    scopes.push(scope);
  };

  const leaveBlock = () => {
    scopes.pop();
  };

  let found = false;

  const visitor = new Visitor({
    BlockStatement: enterBlock,
    'BlockStatement:exit': leaveBlock,
    FunctionDeclaration: enterFunction,
    'FunctionDeclaration:exit': leaveBlock,
    FunctionExpression: enterFunction,
    'FunctionExpression:exit': leaveBlock,
    ArrowFunctionExpression: enterFunction,
    'ArrowFunctionExpression:exit': leaveBlock,
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier') {
        const alias = node.init?.type === 'Identifier' ? findBinding(node.init.name) : undefined;

        const binding = alias ?? {
          updatesImp: node.init !== null && isImpUpdate(node.init, findBinding),
          setsDisk: node.init !== null && hasDiskAssignments(node.init, findBinding),
        };

        scopes.at(-1)?.set(node.id.name, binding);
      }
    },
    AssignmentExpression(node) {
      const target = node.left;

      if (
        target.type === 'MemberExpression' &&
        target.object.type === 'Identifier' &&
        isDiskKey(target.property, target.computed)
      ) {
        const binding = findBinding(target.object.name);

        if (binding !== undefined) {
          binding.setsDisk = true;
        }
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      const [values] = node.arguments;

      if (
        callee.type === 'MemberExpression' &&
        callee.property.type === 'Identifier' &&
        callee.property.name === 'set' &&
        isImpUpdate(callee.object, findBinding) &&
        values !== undefined &&
        hasDiskAssignments(values, findBinding)
      ) {
        found = true;
      }
    },
    TemplateLiteral(node) {
      found ||= hasSQLDiskUpdate(node.quasis.map((part) => part.value.raw).join('?'));
    },
    Literal(node) {
      found ||= typeof node.value === 'string' && hasSQLDiskUpdate(node.value);
    },
  });

  visitor.visit(parseSync(file, source, { preserveParens: false }).program);

  return found;
}

function isImpUpdate(expression: Expression, findBinding: FindBinding): boolean {
  if (expression.type === 'Identifier') {
    return findBinding(expression.name)?.updatesImp === true;
  }

  if (expression.type !== 'CallExpression' || expression.callee.type !== 'MemberExpression') {
    return false;
  }

  const property = expression.callee.property;

  if (property.type === 'Identifier' && property.name === 'updateTable') {
    const [table] = expression.arguments;

    return (
      table?.type === 'Literal' &&
      typeof table.value === 'string' &&
      /^(?:\w+\.)?imps(?: as \w+)?$/u.test(table.value)
    );
  }

  return isImpUpdate(expression.callee.object, findBinding);
}

function hasDiskAssignments(value: Argument, findBinding: FindBinding): boolean {
  if (value.type === 'Identifier') {
    return findBinding(value.name)?.setsDisk === true;
  }

  if (value.type === 'Literal') {
    return typeof value.value === 'string' && isDiskColumn(value.value);
  }

  if (value.type === 'ObjectExpression') {
    return value.properties.some((property) => {
      if (property.type === 'SpreadElement') {
        return hasDiskAssignments(property.argument, findBinding);
      }

      return isDiskKey(property.key, property.computed);
    });
  }

  if (value.type === 'ArrowFunctionExpression' || value.type === 'FunctionExpression') {
    const body = value.body;

    const findOuterBinding: FindBinding = (name) => {
      const isParameter = value.params.some(
        (param) => param.type === 'Identifier' && param.name === name,
      );

      return isParameter ? undefined : findBinding(name);
    };

    if (body === null) {
      return false;
    }

    if (body.type === 'BlockStatement') {
      return body.body.some(
        (statement) =>
          statement.type === 'ReturnStatement' &&
          statement.argument !== null &&
          hasDiskAssignments(statement.argument, findOuterBinding),
      );
    }

    return hasDiskAssignments(body, findOuterBinding);
  }

  if (value.type === 'TSAsExpression' || value.type === 'TSSatisfiesExpression') {
    return hasDiskAssignments(value.expression, findBinding);
  }

  if (value.type === 'LogicalExpression' && value.operator === '&&') {
    return hasDiskAssignments(value.right, findBinding);
  }

  return false;
}

function isDiskColumn(name: string): boolean {
  return name === 'disk_bytes' || name === 'disk_grow_pending' || name === 'disk_changed_at_ms';
}

function isDiskKey(key: PropertyKey, computed: boolean): boolean {
  return (
    (key.type === 'Identifier' && !computed && isDiskColumn(key.name)) ||
    (key.type === 'Literal' && typeof key.value === 'string' && isDiskColumn(key.value))
  );
}

const SQL_IMP_SET =
  /\bupdate\s+(?:or\s+\w+\s+)?(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?imps["`\]]?\s+set\s+(?<setClause>[^;]+)/giu;

const SQL_DISK_ASSIGNMENT =
  /(?:^|,)\s*["`[]?(?:disk_bytes|disk_grow_pending|disk_changed_at_ms)["`\]]?\s*=/iu;

const SQL_STRING_LITERAL = /'(?:''|[^'])*'/gu;

function hasSQLDiskUpdate(sql: string): boolean {
  const statements = sql.replaceAll(SQL_STRING_LITERAL, '?');

  return [...statements.matchAll(SQL_IMP_SET)].some((update) => {
    const [assignments] =
      update.groups?.['setClause']?.split(/\b(?:where|returning|from|order|limit)\b/iu) ?? [];

    return assignments !== undefined && SQL_DISK_ASSIGNMENT.test(assignments);
  });
}
