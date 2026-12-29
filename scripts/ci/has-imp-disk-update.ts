import { Visitor, parseSync } from 'oxc-parser';
import type {
  Argument,
  ArrowFunctionExpression,
  AssignmentExpression,
  BlockStatement,
  Directive,
  Expression,
  Function as FunctionNode,
  PropertyKey,
  Statement,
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

  const directAssignments = new WeakSet<AssignmentExpression>();

  const findScope = (name: string) => scopes.findLast((scope) => scope.has(name));
  const findBinding: FindBinding = (name) => findScope(name)?.get(name);

  const recordAssignments = (statements: readonly (Statement | Directive)[]) => {
    for (const statement of statements) {
      if (
        statement.type === 'ExpressionStatement' &&
        statement.expression.type === 'AssignmentExpression'
      ) {
        directAssignments.add(statement.expression);
      }
    }
  };

  const enterBlock = (block: BlockStatement) => {
    scopes.push(new Map());

    recordAssignments(block.body);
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
    Program: (program) => recordAssignments(program.body),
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
        scopes.at(-1)?.set(node.id.name, buildBinding(node.init, findBinding));
      }
    },
    'AssignmentExpression:exit'(node) {
      const target = node.left;

      if (target.type === 'Identifier' && node.operator === '=') {
        const scope = findScope(target.name);
        const previous = scope?.get(target.name);

        if (scope !== undefined && previous !== undefined) {
          const assigned = buildBinding(node.right, findBinding);

          // A straight-line local assignment replaces the binding. A branch may keep its old value.
          const replaces = scope === scopes.at(-1) && directAssignments.has(node);

          const binding = replaces
            ? assigned
            : {
                updatesImp: previous.updatesImp || assigned.updatesImp,
                setsDisk: previous.setsDisk || assigned.setsDisk,
              };

          scope.set(target.name, binding);
        }
      }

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

function buildBinding(value: Expression | null, findBinding: FindBinding): Binding {
  const alias = value?.type === 'Identifier' ? findBinding(value.name) : undefined;

  return (
    alias ?? {
      updatesImp: value !== null && isImpUpdate(value, findBinding),
      setsDisk: value !== null && hasDiskAssignments(value, findBinding),
    }
  );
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

  if (value.type === 'ConditionalExpression') {
    return (
      hasDiskAssignments(value.consequent, findBinding) ||
      hasDiskAssignments(value.alternate, findBinding)
    );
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

const SQL_TOKEN =
  /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\w+|\S/gu;

function hasSQLDiskUpdate(sql: string): boolean {
  const tokens = (sql.match(SQL_TOKEN) ?? []).filter(
    (token) => !token.startsWith('--') && !token.startsWith('/*'),
  );

  return tokens.some((token, index) => {
    if (token.toLowerCase() !== 'update') {
      return false;
    }

    let tableAt = tokens[index + 1]?.toLowerCase() === 'or' ? index + 3 : index + 1;

    if (tokens[tableAt + 1] === '.') {
      tableAt += 2;
    }

    if (parseSQLIdentifier(tokens[tableAt] ?? '') !== 'imps') {
      return false;
    }

    const setAt = tokens[tableAt + 1]?.toLowerCase() === 'as' ? tableAt + 3 : tableAt + 1;

    return tokens[setAt]?.toLowerCase() === 'set' && hasSQLDiskAssignments(tokens.slice(setAt + 1));
  });
}

function parseSQLIdentifier(token: string): string {
  return token.replaceAll(/^['"`[]|['"`\]]$/gu, '').toLowerCase();
}

const SQL_SET_END = new Set([';', 'where', 'from', 'returning', 'order', 'limit']);

function hasSQLDiskAssignments(tokens: readonly string[]): boolean {
  let depth = 0;
  let leftAt: number | null = 0;

  for (const [index, token] of tokens.entries()) {
    if (token === '(') {
      depth += 1;
    } else if (token === ')') {
      depth -= 1;
    } else if (depth === 0) {
      if (SQL_SET_END.has(token.toLowerCase())) {
        return false;
      }

      if (token === ',') {
        leftAt = index + 1;
      } else if (token === '=' && leftAt !== null) {
        if (
          tokens.slice(leftAt, index).some((column) => isDiskColumn(parseSQLIdentifier(column)))
        ) {
          return true;
        }

        leftAt = null;
      }
    }
  }

  return false;
}
