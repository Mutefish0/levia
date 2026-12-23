import { analyze, type Scope } from "periscopic";
import isReference from "is-reference";
import { walk } from "estree-walker";
import { parseSnippetWithOxc } from "./ast.js";

export interface LocalFnSummary {
  name: string;
  directReactiveReads: Set<string>;
  directFnRefs: Set<string>;
  setterViolations: Array<{ setterName: string; varName: string }>;
  listViolations: Array<{ listName: string; method: string }>;
}

export interface CallGraph {
  functions: Map<string, LocalFnSummary>;
}

export interface TraceResult {
  reactiveReads: Set<string>;
  setterViolations: Array<{ setterName: string; varName: string; via?: string }>;
  listViolations: Array<{ listName: string; method: string; via?: string }>;
}

const LIST_MUTATING_METHODS = new Set(["add", "remove", "swap", "clear"]);

function parseSnippet(source: string, kind: "expr" | "body"): any {
  return parseSnippetWithOxc(source, kind).ast;
}

function scanAstNode(
  ast: any,
  reactiveVars: ReadonlySet<string>,
  localFnNames: ReadonlySet<string>,
  listVars: ReadonlySet<string>,
  setterVars: ReadonlyMap<string, string>,
  ownerScope: Scope | null,
): {
  directReactiveReads: Set<string>;
  directFnRefs: Set<string>;
  setterViolations: Array<{ setterName: string; varName: string }>;
  listViolations: Array<{ listName: string; method: string }>;
} {
  const analyzed = analyze(ast);
  const scopeMap = analyzed.map;
  let currentScope: Scope = analyzed.scope;
  const scopeStack: Scope[] = [];

  const directReactiveReads = new Set<string>();
  const directFnRefs = new Set<string>();
  const setterViolations: Array<{ setterName: string; varName: string }> = [];
  const listViolations: Array<{ listName: string; method: string }> = [];

  function isOuter(name: string, scope: Scope): boolean {
    return scope.find_owner(name) === ownerScope;
  }

  walk(ast, {
    enter(node: any, parent: any) {
      if (!node || typeof node.type !== "string") return;

      // Track list mutating method calls
      if (
        node.type === "MemberExpression" &&
        !node.computed &&
        node.object?.type === "Identifier" &&
        node.property?.type === "Identifier"
      ) {
        const objName: string = node.object.name;
        const propName: string = node.property.name;
        if (
          listVars.has(objName) &&
          LIST_MUTATING_METHODS.has(propName) &&
          isOuter(objName, currentScope)
        ) {
          listViolations.push({ listName: objName, method: propName });
        }
      }

      if (
        node.type === "CallExpression" &&
        node.callee?.type === "Identifier" &&
        setterVars.has(node.callee.name) &&
        isOuter(node.callee.name, currentScope)
      ) {
        setterViolations.push({
          setterName: node.callee.name,
          varName: setterVars.get(node.callee.name)!,
        });
      }

      if (
        node.type === "Identifier" &&
        !(parent?.type === "VariableDeclarator" && parent.id === node) &&
        isReference(node, parent) &&
        isOuter(node.name, currentScope)
      ) {
        if (reactiveVars.has(node.name)) {
          directReactiveReads.add(node.name);
        }
        if (localFnNames.has(node.name)) {
          directFnRefs.add(node.name);
        }
      }

      if (scopeMap.has(node)) {
        scopeStack.push(currentScope);
        currentScope = scopeMap.get(node)!;
      }
    },
    leave(node: any) {
      if (node && scopeMap.has(node)) {
        currentScope = scopeStack.pop()!;
      }
    },
  });

  return {
    directReactiveReads,
    directFnRefs,
    setterViolations,
    listViolations,
  };
}

export function buildCallGraph(
  initStatements: ReadonlyArray<string>,
  reactiveVars: ReadonlySet<string>,
  listVars: ReadonlySet<string> = new Set(),
  setterVars: ReadonlyMap<string, string> = new Map(),
): CallGraph {
  const fnNodes = new Map<string, any>();

  for (const code of initStatements) {
    let ast: any;
    try {
      ast = parseSnippet(code, "body");
    } catch {
      continue;
    }
    for (const stmt of ast.body ?? []) {
      if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
        fnNodes.set(stmt.id.name, stmt);
      } else if (stmt.type === "VariableDeclaration") {
        for (const decl of stmt.declarations ?? []) {
          if (
            decl.id?.type === "Identifier" &&
            (decl.init?.type === "ArrowFunctionExpression" ||
              decl.init?.type === "FunctionExpression")
          ) {
            fnNodes.set(decl.id.name, decl.init);
          }
        }
      }
    }
  }

  const localFnNames = new Set(fnNodes.keys());
  const functions = new Map<string, LocalFnSummary>();

  for (const [fnName, fnAst] of fnNodes) {
    const summary = scanAstNode(
      fnAst,
      reactiveVars,
      localFnNames,
      listVars,
      setterVars,
      null,
    );
    functions.set(fnName, {
      name: fnName,
      ...summary,
    });
  }

  return { functions };
}

export function traceCallChain(
  source: string,
  kind: "expr" | "body",
  graph: CallGraph,
  reactiveVars: ReadonlySet<string>,
  listVars: ReadonlySet<string> = new Set(),
  setterVars: ReadonlyMap<string, string> = new Map(),
): TraceResult {
  const ast = parseSnippet(source, kind);
  const localFnNames = new Set(graph.functions.keys());
  const root = scanAstNode(
    ast,
    reactiveVars,
    localFnNames,
    listVars,
    setterVars,
    null,
  );

  const reactiveReads = new Set<string>(root.directReactiveReads);
  const setterViolations: TraceResult["setterViolations"] = [
    ...root.setterViolations,
  ];
  const listViolations: TraceResult["listViolations"] = [
    ...root.listViolations,
  ];

  const visited = new Set<string>();
  const queue = [...root.directFnRefs];

  while (queue.length > 0) {
    const fnName = queue.shift()!;
    if (visited.has(fnName)) continue;
    visited.add(fnName);

    const summary = graph.functions.get(fnName);
    if (!summary) continue;

    for (const r of summary.directReactiveReads) {
      reactiveReads.add(r);
    }
    for (const v of summary.setterViolations) {
      setterViolations.push({ ...v, via: fnName });
    }
    for (const v of summary.listViolations) {
      listViolations.push({ ...v, via: fnName });
    }
    for (const nextFn of summary.directFnRefs) {
      if (!visited.has(nextFn)) {
        queue.push(nextFn);
      }
    }
  }

  return { reactiveReads, setterViolations, listViolations };
}
