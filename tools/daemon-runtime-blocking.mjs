import ts from 'typescript';

const PROCESS_APIS = ['execSync', 'execFileSync', 'spawnSync'];
const BUILTIN_SOURCES = new Map([
  ['child_process', `${PROCESS_APIS.map((api) => `export declare function ${api}(): void;`).join('\n')}
    declare const childProcess: unknown;
    export default childProcess;`],
  ['module', 'export declare function createRequire(): unknown;'],
  ['worker_threads', 'export declare class Worker {}'],
]);
const ALTERNATIVES = new Map([
  ...PROCESS_APIS.map((api) => [`child_process.${api}`, api.slice(0, -4)]),
  ['Atomics.wait', 'Atomics.waitAsync'],
]);

// The audited Git wrappers are identified by their declarations, including local
// functions and methods whose names also occur in unrelated business code.
const GIT_WRAPPERS = new Map([
  ['core/vcs/git.mts:runGitSync', 'runGitSync'],
  ['core/project/manager.mts:ProjectManager.git', 'ProjectManager.git'],
  ['core/project/manager.mts:ProjectManager.gitOutput', 'ProjectManager.gitOutput'],
].map(([declaration, api]) => [`apps/daemon/lib/${declaration}`, api]));

function runtimeSource(file) {
  return /^(?:apps\/daemon\/lib|packages)\//.test(file)
    && !/(?:^|\/)(?:tests|tools|scripts|fixtures)\/|\.(?:spec|e2e)\.[^.]+$/.test(file);
}

function runtimeEntry(file) {
  return /^apps\/daemon\/lib\/(?:main\.mts$|daemon\/daemon\.mts$|server\/|daemon\/(?:services|execution)\/)/.test(file);
}

function gitWrapperOrigin(declaration, name) {
  const { parent } = declaration;
  let owner;
  if (ts.isFunctionDeclaration(declaration) && ts.isSourceFile(parent)) {
    owner = name;
  } else if (ts.isMethodDeclaration(declaration) && ts.isClassDeclaration(parent) && ts.isSourceFile(parent.parent)) {
    owner = `${parent.name?.text}.${name}`;
  } else if (ts.isVariableDeclaration(declaration) && ts.isVariableStatement(parent.parent)) {
    const block = parent.parent.parent;
    if (ts.isBlock(block) && ts.isFunctionDeclaration(block.parent) && ts.isSourceFile(block.parent.parent)) {
      owner = `${block.parent.name?.text}.${name}`;
    }
  }
  if (owner) return GIT_WRAPPERS.get(`${declaration.getSourceFile().fileName}:${owner}`);
}

function scopeName(node) {
  const names = [];
  for (let current = node.parent; current; current = current.parent) {
    if (!ts.isFunctionLike(current) && !ts.isClassLike(current)) continue;
    const parent = current.parent;
    const name = current.name ?? ((ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)
      || ts.isPropertyAssignment(parent)) ? parent.name : undefined);
    if (name) names.unshift(name.getText());
    else if (ts.isConstructorDeclaration(current)) names.unshift('constructor');
  }
  return names.join('.');
}

export function findDaemonBlockingCalls(sourceFiles, resolveImport) {
  const sources = new Map([...sourceFiles].filter(([file, source]) => runtimeSource(file) && !source.isDeclarationFile));
  const builtins = new Map();
  for (const [name, text] of BUILTIN_SOURCES) {
    const file = `__architecture_${name}.d.ts`;
    builtins.set(file, name);
    sources.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  }

  function resolve(from, spec) {
    const builtin = `__architecture_${spec.replace(/^node:/, '')}.d.ts`;
    const file = builtins.has(builtin) ? builtin : resolveImport(from, spec);
    return sources.has(file) ? file : undefined;
  }

  // Bind the already parsed workspace files without loading external types or
  // type-checking the project. Model the Node exports used by this rule.
  const options = { noLib: true, types: [], allowJs: true, moduleDetection: ts.ModuleDetectionKind.Force };
  const program = ts.createProgram([...sources.keys()], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (file, sourceOptions) => {
      const source = sources.get(file);
      if (source && typeof sourceOptions === 'object') sourceOptions.setExternalModuleIndicator?.(source);
      return source;
    },
    getCurrentDirectory: () => '/',
    resolveModuleNames: (specs, from) => specs.map((spec) => {
      const file = resolve(from.replace(/^\//, ''), spec);
      return file && { resolvedFileName: file };
    }),
  });
  const checker = program.getTypeChecker();
  const atomics = Symbol('Atomics');
  const global = Symbol('globalThis');
  const nodeRequire = Symbol('require');
  const createRequire = Symbol('createRequire');
  const worker = Symbol('Worker');

  function moduleCallSpecifier(node, callee) {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword || callee === nodeRequire) {
      return literalText(node.arguments[0]);
    }
  }

  function moduleSymbol(file, spec) {
    const source = sources.get(resolve(file, spec));
    if (source) return checker.getSymbolAtLocation(source);
  }

  function memberOrigin(receiver, name, seen) {
    if (receiver === global && name === 'Atomics') return atomics;
    if (receiver === atomics && name === 'wait') return 'Atomics.wait';
    if (receiver?.flags & ts.SymbolFlags.Module) {
      const member = checker.getExportsOfModule(receiver).find((symbol) => symbol.name === name);
      return symbolOrigin(member, seen);
    }
  }

  function bindingOrigin(binding, seen) {
    const pattern = binding.parent;
    if (!ts.isObjectBindingPattern(pattern) || binding.dotDotDotToken) return;
    const name = propertyName(binding.propertyName ?? binding.name);
    if (name === undefined) return;
    const declaration = pattern.parent;
    if (ts.isBindingElement(declaration)) return memberOrigin(bindingOrigin(declaration, seen), name, seen);
    if (ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
      return memberOrigin(expressionOrigin(declaration.initializer, seen), name, seen);
    }
  }

  function symbolOrigin(symbol, seen) {
    if (!symbol || seen.has(symbol)) return;
    seen.add(symbol);
    if (symbol.flags & ts.SymbolFlags.Alias) {
      if (symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return;
      return symbolOrigin(checker.getImmediateAliasedSymbol(symbol), seen);
    }
    if (symbol.flags & ts.SymbolFlags.Module) return symbol;
    const declaration = symbol.valueDeclaration;
    if (!declaration) return;
    const file = declaration.getSourceFile().fileName;
    switch (builtins.get(file)) {
      case 'child_process':
        return symbol.name === 'childProcess' ? checker.getSymbolAtLocation(declaration.getSourceFile()) : `child_process.${symbol.name}`;
      case 'module': return createRequire;
      case 'worker_threads': return worker;
    }
    const wrapper = gitWrapperOrigin(declaration, symbol.name);
    if (wrapper) return wrapper;
    if (ts.isBindingElement(declaration)) return bindingOrigin(declaration, seen);
    if (ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
      return expressionOrigin(declaration.initializer, seen);
    }
    if (ts.isExportAssignment(declaration)) return expressionOrigin(declaration.expression, seen);
  }

  function expressionOrigin(expression, seen) {
    if (!expression) return;
    let node = expression;
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
        || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (!symbol && node.text === 'Atomics') return atomics;
      if (!symbol && node.text === 'require') return nodeRequire;
      if (!symbol?.declarations?.length && node.text === 'globalThis') return global;
      return symbolOrigin(symbol, seen);
    }
    if (ts.isAwaitExpression(node)) return expressionOrigin(node.expression, seen);
    if (ts.isCallExpression(node)) {
      const callee = expressionOrigin(node.expression, seen);
      if (callee === createRequire) return nodeRequire;
      const spec = moduleCallSpecifier(node, callee);
      if (spec !== undefined) return moduleSymbol(node.getSourceFile().fileName, spec);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text : literalText(node.argumentExpression);
      if (name === undefined) return;
      const member = memberOrigin(expressionOrigin(node.expression, seen), name, seen);
      if (member) return member;
      // These two audited Git wrappers are class methods. Resolve the property
      // declaration through its receiver so an unrelated object's method passes.
      if (name === 'git' || name === 'gitOutput') {
        return symbolOrigin(checker.getTypeAtLocation(node.expression).getProperty(name), seen);
      }
    }
  }

  function workerSpecifier(node) {
    const url = node.arguments?.[0];
    if (!url || !ts.isNewExpression(url) || !ts.isIdentifier(url.expression) || url.expression.text !== 'URL'
        || checker.getSymbolAtLocation(url.expression)) return;
    const [target, base] = url.arguments ?? [];
    const spec = literalText(target);
    if (spec?.startsWith('.') && base && ts.isPropertyAccessExpression(base) && base.name.text === 'url'
        && ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword
        && expressionOrigin(node.expression, new Set()) === worker) return spec;
  }

  const calls = [];
  const entries = [...sources.keys()].filter(runtimeEntry);
  const queue = new Set(entries);
  const imports = new Map();
  const workerEntries = new Set();
  for (const file of queue) {
    const source = sources.get(file);
    const dependencies = new Set();
    imports.set(file, dependencies);
    function visit(node) {
      let spec;
      if (ts.isCallExpression(node)) {
        const api = expressionOrigin(node.expression, new Set());
        spec = moduleCallSpecifier(node, api);
        if (typeof api === 'string') {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          calls.push({ file, line, owner: scopeName(node) || '<module>', api });
        }
      } else if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (!node.isTypeOnly && !node.importClause?.isTypeOnly
            && (node.importClause?.name || !bindings?.elements?.length || bindings.elements.some((member) => !member.isTypeOnly))) {
          spec = literalText(node.moduleSpecifier);
        }
      } else if (ts.isExternalModuleReference(node) && !node.parent.isTypeOnly) {
        spec = literalText(node.expression);
      } else if (ts.isNewExpression(node)) {
        const workerSpec = workerSpecifier(node);
        if (workerSpec !== undefined) workerEntries.add(resolve(file, workerSpec));
      }
      if (spec !== undefined) {
        const target = resolve(file, spec);
        if (target && !builtins.has(target)) {
          dependencies.add(target);
          queue.add(target);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  // A Worker URL is a separate entry. A value import from the daemon still
  // brings a shared module into scope, even if it is also a Worker entry.
  const mainThread = new Set(entries.filter((file) => !workerEntries.has(file)));
  for (const file of mainThread) {
    for (const target of imports.get(file)) mainThread.add(target);
  }
  return calls.filter(({ file }) => mainThread.has(file));
}

function literalText(node) {
  if (node && ts.isStringLiteralLike(node)) return node.text;
}

function propertyName(node) {
  if (ts.isComputedPropertyName(node)) return literalText(node.expression);
  return ts.isIdentifier(node) ? node.text : literalText(node);
}

export function daemonBlockingErrors(calls, exceptions) {
  const remaining = new Map();
  for (const [file, { migration, sites }] of Object.entries(exceptions)) {
    for (const [owner, api, count] of sites) {
      remaining.set(JSON.stringify([file, owner, api]), { file, owner, api, count, migration });
    }
  }
  const errors = [];
  for (const { file, line, owner, api } of calls) {
    const exception = remaining.get(JSON.stringify([file, owner, api]));
    if (exception?.count > 0) {
      exception.count--;
    } else {
      const reason = exception ? 'daemon runtime blocking exception exceeded' : 'daemon runtime blocking call';
      errors.push(`${file}:${line}: ${reason} in ${owner}: ${api}; use ${ALTERNATIVES.get(api) ?? 'runGit'} instead`);
    }
  }
  for (const { file, owner, api, count, migration } of remaining.values()) {
    if (count > 0) errors.push(`${file}: stale daemon runtime blocking exception in ${owner}: ${api} (${count} unused; ${migration})`);
  }
  return errors;
}
