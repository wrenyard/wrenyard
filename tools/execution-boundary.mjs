// Static architecture guards for the daemon agent execution surface.
//
// Enforces 4 hard boundaries:
//   1) `@wrenyard/client-pi` and `@wrenyard/client-acp` may only be imported
//      inside `apps/daemon/lib/daemon/execution/drivers/{pi,acp}/*`
//      (excluding the client packages themselves and tests/tools).
//   2) Upper layers must never import `apps/daemon/lib/daemon/execution/drivers/*`
//      directly.
//   3) Upper layers must enter the execution layer exclusively through
//      `apps/daemon/lib/daemon/execution/index.mts` or `contract.mts`, never
//      importing other internal files under `apps/daemon/lib/daemon/execution/`.
//   4) `apps/daemon/lib/daemon/execution/**` must have zero `ModelRoleSlot`,
//      `resolveRoleLaunch*`, or `roleAllowsAcp` imports/references and zero
//      business-role (`worker`, `reviewer`, `planner`, `ticket-bot`, or
//      `owner.kind`) branching.
import path from 'node:path';
import ts from 'typescript';

export const EXECUTION_PREFIX = 'apps/daemon/lib/daemon/execution/';
export const EXECUTION_DRIVERS_PREFIX = 'apps/daemon/lib/daemon/execution/drivers/';
export const EXECUTION_PI_DRIVER_PREFIX = 'apps/daemon/lib/daemon/execution/drivers/pi/';
export const EXECUTION_ACP_DRIVER_PREFIX = 'apps/daemon/lib/daemon/execution/drivers/acp/';
export const EXECUTION_PUBLIC_ENTRIES = new Set([
  'apps/daemon/lib/daemon/execution/index.mts',
  'apps/daemon/lib/daemon/execution/contract.mts',
]);

export const BUSINESS_ROLES = new Set(['worker', 'reviewer', 'planner', 'ticket-bot']);
export const FORBIDDEN_ROLE_SYMBOLS = new Set([
  'ModelRoleSlot',
  'resolveRoleLaunchModel',
  'resolveRoleLaunchChain',
  'roleAllowsAcp',
]);

function isForbiddenRoleSymbol(name) {
  return FORBIDDEN_ROLE_SYMBOLS.has(name) || name.startsWith('resolveRoleLaunch');
}

const EQUALITY_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function isTestOrToolFile(relFile) {
  return relFile.includes('/tests/')
    || relFile.startsWith('tests/')
    || relFile.startsWith('tools/')
    || relFile.includes('/tools/')
    || relFile.includes('/scripts/')
    || /\.(?:spec|test|e2e)\.[cm]?[jt]sx?$/.test(relFile);
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)
      || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur)
      || ts.isNonNullExpression(cur)
      || ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

function stringLiteralValue(node) {
  const cur = unwrapExpr(node);
  if (cur && (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur))) {
    return cur.text;
  }
  return undefined;
}

function propertyNameText(name) {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return stringLiteralValue(name.expression);
  }
  return undefined;
}

function isOwnerKindAccess(node) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  let obj;
  let prop;
  if (ts.isPropertyAccessExpression(cur)) {
    obj = unwrapExpr(cur.expression);
    prop = cur.name.text;
  } else if (ts.isElementAccessExpression(cur)) {
    obj = unwrapExpr(cur.expression);
    prop = stringLiteralValue(cur.argumentExpression);
  } else {
    return false;
  }
  if (prop !== 'kind' || !obj) return false;
  if (ts.isIdentifier(obj)) return obj.text === 'owner';
  if (ts.isPropertyAccessExpression(obj)) return obj.name.text === 'owner';
  if (ts.isElementAccessExpression(obj)) return stringLiteralValue(obj.argumentExpression) === 'owner';
  return false;
}

function collectBusinessRoleLiteralsFromArray(node) {
  const found = [];
  if (!ts.isArrayLiteralExpression(node)) return found;
  for (const elem of node.elements) {
    const val = stringLiteralValue(elem);
    if (val && BUSINESS_ROLES.has(val)) found.push(val);
  }
  return found;
}

function resolveImportTarget(fromRel, spec, resolveImport) {
  const resolved = resolveImport?.(fromRel, spec);
  if (typeof resolved === 'string' && resolved.length > 0) {
    return path.posix.normalize(resolved);
  }
  if (spec.startsWith('.')) {
    const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    if (normalized === 'apps/daemon/lib/daemon/execution' || normalized === 'apps/daemon/lib/daemon/execution/') {
      return 'apps/daemon/lib/daemon/execution/index.mts';
    }
    return normalized;
  }
  return null;
}

function clientPackageOf(spec) {
  if (spec === '@wrenyard/client-pi' || spec.startsWith('@wrenyard/client-pi/')) return '@wrenyard/client-pi';
  if (spec === '@wrenyard/client-acp' || spec.startsWith('@wrenyard/client-acp/')) return '@wrenyard/client-acp';
  return null;
}

function checkSpecifiers(file, sf, resolveImport, errors) {
  const inExecution = file.startsWith(EXECUTION_PREFIX);
  const inDrivers = file.startsWith(EXECUTION_DRIVERS_PREFIX);
  const inPiDriver = file.startsWith(EXECUTION_PI_DRIVER_PREFIX);
  const inAcpDriver = file.startsWith(EXECUTION_ACP_DRIVER_PREFIX);

  function checkSpec(node, spec) {
    const line = lineOf(sf, node);

    // Rule 1: @wrenyard/client-pi and @wrenyard/client-acp only inside execution/drivers/*.
    const clientPkg = clientPackageOf(spec);
    if (clientPkg) {
      const isSelfPackage =
        (clientPkg === '@wrenyard/client-pi' && file.startsWith('packages/agent/client-pi/'))
        || (clientPkg === '@wrenyard/client-acp' && file.startsWith('packages/agent/client-acp/'));
      const allowedDriver =
        (clientPkg === '@wrenyard/client-pi' && inPiDriver)
        || (clientPkg === '@wrenyard/client-acp' && inAcpDriver);
      if (!isSelfPackage && !allowedDriver) {
        const expected = clientPkg === '@wrenyard/client-pi'
          ? EXECUTION_PI_DRIVER_PREFIX
          : EXECUTION_ACP_DRIVER_PREFIX;
        errors.push(
          `${file}:${line}: execution boundary violation [client-isolation]: "${spec}" may only be imported inside ${expected}`,
        );
      }
      return;
    }

    const target = resolveImportTarget(file, spec, resolveImport);
    if (!target) return;

    // Rule 2: no direct imports of execution/drivers/* outside the facade and same-driver siblings.
    const targetsDrivers =
      target.startsWith(EXECUTION_DRIVERS_PREFIX)
      || target === 'apps/daemon/lib/daemon/execution/drivers';
    if (targetsDrivers) {
      const sameDriver =
        (inPiDriver && target.startsWith(EXECUTION_PI_DRIVER_PREFIX))
        || (inAcpDriver && target.startsWith(EXECUTION_ACP_DRIVER_PREFIX));
      const isFacade = file === 'apps/daemon/lib/daemon/execution/index.mts';
      if (!sameDriver && !isFacade) {
        errors.push(
          `${file}:${line}: execution boundary violation [driver-direct-import]: must not import execution/drivers/* directly ("${spec}")`,
        );
      }
      return;
    }

    // Rule 3: upper layers must enter execution/ exclusively through index.mts or contract.mts.
    if (!inExecution && !inDrivers && target.startsWith(EXECUTION_PREFIX)) {
      if (!EXECUTION_PUBLIC_ENTRIES.has(target)) {
        errors.push(
          `${file}:${line}: execution boundary violation [facade-bypass]: upper layers must import execution/index.mts or execution/contract.mts instead of "${spec}"`,
        );
      }
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpec(node.moduleSpecifier, node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpec(node.moduleSpecifier, node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node)
      && node.arguments[0]
      && ts.isStringLiteralLike(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      checkSpec(node.arguments[0], node.arguments[0].text);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      checkSpec(node.expression, node.expression.text);
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)
    ) {
      checkSpec(node.argument.literal, node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

function checkZeroBusinessRoleCoupling(file, sf, errors) {
  const reportedForbiddenRoleSymbols = new Set();

  function reportForbiddenRoleSymbol(node, symbol) {
    const line = lineOf(sf, node);
    const key = `${line}:${symbol}`;
    if (reportedForbiddenRoleSymbols.has(key)) return;
    reportedForbiddenRoleSymbols.add(key);
    errors.push(
      `${file}:${line}: execution boundary violation [role-coupling]: execution layer must not import or reference ${symbol}`,
    );
  }

  function visit(node) {
    // 4a: Forbidden role-routing symbol imports / exports / references
    // (ModelRoleSlot, resolveRoleLaunch*, roleAllowsAcp).
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const symbol = (node.propertyName ?? node.name).text;
      if (isForbiddenRoleSymbol(symbol)) {
        reportForbiddenRoleSymbol(node, symbol);
      }
    } else if (ts.isIdentifier(node) && isForbiddenRoleSymbol(node.text)) {
      reportForbiddenRoleSymbol(node, node.text);
    } else if (ts.isElementAccessExpression(node)) {
      const prop = stringLiteralValue(node.argumentExpression);
      if (prop && isForbiddenRoleSymbol(prop)) {
        reportForbiddenRoleSymbol(node, prop);
      }
    }

    // 4b: Equality / inequality comparison against a business role literal or owner.kind.
    if (ts.isBinaryExpression(node) && EQUALITY_OPERATORS.has(node.operatorToken.kind)) {
      const leftLit = stringLiteralValue(node.left);
      const rightLit = stringLiteralValue(node.right);
      const roleLit = (leftLit && BUSINESS_ROLES.has(leftLit))
        ? leftLit
        : (rightLit && BUSINESS_ROLES.has(rightLit))
          ? rightLit
          : undefined;
      if (roleLit) {
        errors.push(
          `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not branch on business role "${roleLit}"`,
        );
      } else if (isOwnerKindAccess(node.left) || isOwnerKindAccess(node.right)) {
        errors.push(
          `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not branch on owner.kind`,
        );
      }
    }

    // 4c: switch (owner.kind) and case '<business-role>':.
    if (ts.isSwitchStatement(node) && isOwnerKindAccess(node.expression)) {
      errors.push(
        `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not switch on owner.kind`,
      );
    }
    if (ts.isCaseClause(node)) {
      const val = stringLiteralValue(node.expression);
      if (val && BUSINESS_ROLES.has(val)) {
        errors.push(
          `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not branch on business role case "${val}"`,
        );
      }
    }

    // 4d: Membership checks (.includes / .has) involving business roles.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === 'includes' || method === 'has') {
        const argLit = node.arguments[0] ? stringLiteralValue(node.arguments[0]) : undefined;
        if (argLit && BUSINESS_ROLES.has(argLit)) {
          errors.push(
            `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not branch on business role "${argLit}"`,
          );
        } else {
          const receiver = unwrapExpr(node.expression.expression);
          let roleList = [];
          if (receiver && ts.isArrayLiteralExpression(receiver)) {
            roleList = collectBusinessRoleLiteralsFromArray(receiver);
          } else if (
            receiver
            && ts.isNewExpression(receiver)
            && ts.isIdentifier(receiver.expression)
            && receiver.expression.text === 'Set'
            && receiver.arguments?.[0]
          ) {
            roleList = collectBusinessRoleLiteralsFromArray(unwrapExpr(receiver.arguments[0]));
          }
          if (roleList.length > 0) {
            errors.push(
              `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not branch on business roles (${roleList.join(', ')})`,
            );
          }
        }
      }
    }

    // 4e: Standalone role list/Set literals enumerating >= 2 business roles (e.g. `new Set(['worker', 'reviewer'])`).
    if (ts.isArrayLiteralExpression(node)) {
      const roles = [...new Set(collectBusinessRoleLiteralsFromArray(node))];
      if (roles.length >= 2) {
        // Avoid double-reporting when already handled as direct receiver of .includes() / new Set(...).has().
        const parent = node.parent;
        const alreadyReported =
          (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent)
            && (parent.name.text === 'includes' || parent.name.text === 'has'))
          || (ts.isNewExpression(parent) && ts.isPropertyAccessExpression(parent.parent)
            && ts.isCallExpression(parent.parent.parent) && parent.parent.name.text === 'has');
        if (!alreadyReported) {
          errors.push(
            `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not enumerate business roles (${roles.join(', ')})`,
          );
        }
      }
    }

    // 4f: `role in obj` or object-literal / Map dispatch keyed by business role names.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
      const leftLit = stringLiteralValue(node.left);
      if (leftLit && BUSINESS_ROLES.has(leftLit)) {
        errors.push(
          `${file}:${lineOf(sf, node)}: execution boundary violation [role-coupling]: execution layer must not branch on business role "${leftLit}"`,
        );
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
          const key = propertyNameText(prop.name);
          if (key && BUSINESS_ROLES.has(key)) {
            errors.push(
              `${file}:${lineOf(sf, prop)}: execution boundary violation [role-coupling]: execution layer must not dispatch by business role key "${key}"`,
            );
          }
        }
      }
    }
    if (
      ts.isNewExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'Map'
      && node.arguments?.[0]
    ) {
      const entries = unwrapExpr(node.arguments[0]);
      if (entries && ts.isArrayLiteralExpression(entries)) {
        for (const entry of entries.elements) {
          const tuple = unwrapExpr(entry);
          if (tuple && ts.isArrayLiteralExpression(tuple) && tuple.elements[0]) {
            const key = stringLiteralValue(tuple.elements[0]);
            if (key && BUSINESS_ROLES.has(key)) {
              errors.push(
                `${file}:${lineOf(sf, tuple)}: execution boundary violation [role-coupling]: execution layer must not dispatch by business role key "${key}"`,
              );
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }
  visit(sf);
}

/**
 * Inspect parsed TypeScript/JavaScript source files for execution-layer
 * dependency boundary and zero-business-role-coupling violations.
 */
export function executionBoundaryErrors(sourceFiles, resolveImport) {
  const errors = [];
  for (const [rawFile, sf] of sourceFiles) {
    const file = path.posix.normalize(rawFile.replaceAll('\\', '/'));
    if (isTestOrToolFile(file)) continue;
    checkSpecifiers(file, sf, resolveImport, errors);
    if (file.startsWith(EXECUTION_PREFIX)) {
      checkZeroBusinessRoleCoupling(file, sf, errors);
    }
  }
  return errors;
}
