import { walk } from "estree-walker";
import { parseSync } from "oxc-parser";
import ts from "typescript";
import { b, printExpr } from "./ast-builder.js";

export function parseTsxModule(
  source: string,
  filename = "component.tsx",
): any {
  const res = parseSync(filename, source, {
    lang: "tsx",
    sourceType: "module",
  });
  if (res.errors.length > 0) {
    throw new Error(
      `[Levia] Syntax error in "${filename}": ${res.errors[0].message}`,
    );
  }
  return res.program;
}

export function stripTsSnippet(code: string, kind: "expr" | "body"): string {
  const input =
    kind === "expr"
      ? `const __levia_expr__ = (${code});`
      : `function __levia_body__() {\n${code}\n}`;
  let out = ts
    .transpileModule(input, {
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
      },
    })
    .outputText.trim();

  if (kind === "expr") {
    const prefix = "const __levia_expr__ =";
    if (out.startsWith(prefix)) out = out.slice(prefix.length).trim();
    if (out.endsWith(";")) out = out.slice(0, -1).trim();
    if (out.startsWith("(") && out.endsWith(")")) out = out.slice(1, -1).trim();
    return out;
  }

  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return out.slice(start + 1, end).trim();
  }
  return out;
}

export interface ParsedSnippet {
  ast: any;
  text: string;
  unwrap: (rewritten: string) => string;
}

export function parseSnippetWithOxc(
  source: string,
  kind: "expr" | "body",
): ParsedSnippet {
  function tryParse(raw: string): ParsedSnippet | null {
    if (kind === "expr") {
      const text = `(${raw})`;
      const res = parseSync("snippet.js", text, {
        lang: "js",
        sourceType: "script",
      });
      if (res.errors.length > 0) return null;
      const stmt = res.program.body[0] as any;
      let expr = stmt?.expression;
      while (expr?.type === "ParenthesizedExpression") {
        expr = expr.expression;
      }
      if (!expr) return null;
      return {
        ast: expr,
        text,
        unwrap: (code) => code.trim(),
      };
    }

    const prefix = "function __levia_body__() {\n";
    const suffix = "\n}";
    const text = `${prefix}${raw}${suffix}`;
    const res = parseSync("snippet.js", text, {
      lang: "js",
      sourceType: "script",
    });
    if (res.errors.length > 0) return null;
    const block = (res.program.body[0] as any).body;
    return {
      ast: block,
      text,
      unwrap: (code) => {
        const t = code.trim();
        return t.startsWith("{") && t.endsWith("}") ? t.slice(1, -1).trim() : t;
      },
    };
  }

  const direct = tryParse(source);
  if (direct) return direct;

  const stripped = stripTsSnippet(source, kind);
  const retried = tryParse(stripped);
  if (retried) return retried;

  throw new Error(`[Levia] Failed to parse ${kind} snippet: ${source}`);
}

function unwrapParens(node: any): any {
  let cur = node;
  while (cur && cur.type === "ParenthesizedExpression") {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Parse a JS expression with `oxc-parser` and return its static primitive value
 * (`string | boolean`) if and only if the AST is a pure literal (including
 * parenthesized literals or no-substitution template literals).
 */
export function extractStaticLiteral(expr: string): string | boolean | null {
  const res = parseSync("literal.js", `(${expr})`, {
    lang: "js",
    sourceType: "script",
  });
  if (res.errors.length > 0 || res.program.body.length !== 1) return null;
  const stmt = res.program.body[0] as any;
  if (stmt.type !== "ExpressionStatement") return null;
  const node = unwrapParens(stmt.expression);
  if (!node) return null;
  if (node.type === "Literal") {
    if (typeof node.value === "string" || typeof node.value === "boolean") {
      return node.value;
    }
  }
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked ?? null;
  }
  return null;
}

/**
 * Check via `oxc-parser` AST whether an expression is already atomic
 * (identifier, literal, member expression, or static template literal)
 * and therefore needs no outer parentheses when substituted.
 */
export function isAtomicExpression(expr: string): boolean {
  const res = parseSync("expr.js", `(${expr})`, {
    lang: "js",
    sourceType: "script",
  });
  if (res.errors.length > 0 || res.program.body.length !== 1) return false;
  const stmt = res.program.body[0] as any;
  if (stmt.type !== "ExpressionStatement") return false;
  const node = unwrapParens(stmt.expression);
  if (!node) return false;
  return (
    node.type === "Identifier" ||
    node.type === "Literal" ||
    node.type === "MemberExpression" ||
    (node.type === "TemplateLiteral" && node.expressions.length === 0)
  );
}

/**
 * Check via AST whether a parsed statement/block body contains a top-level `return`
 * statement (ignoring `return` inside nested functions, strings, or comments).
 */
export function hasTopLevelReturn(bodyAst: any): boolean {
  let found = false;
  walk(bodyAst, {
    enter(node: any) {
      if (found) {
        this.skip();
        return;
      }
      if (node.type === "ReturnStatement") {
        found = true;
        this.skip();
        return;
      }
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        this.skip();
      }
    },
  });
  return found;
}

/**
 * Rewrite top-level `return` statements in an effect/dispose body into a zero-closure
 * labeled block (`__eff: { ... break __eff; }`) via pure AST transformation,
 * leaving `return` inside nested functions, strings, and comments untouched.
 */
export function rewriteTopLevelReturnsToBreak(code: string): string {
  const { ast } = parseSnippetWithOxc(code, "body");
  let foundReturn = false;
  const usedLabels = new Set<string>();

  walk(ast, {
    enter(node: any) {
      if (node.type === "LabeledStatement" && node.label?.type === "Identifier") {
        usedLabels.add(node.label.name);
      }
      if (node.type === "ReturnStatement") {
        foundReturn = true;
        this.skip();
        return;
      }
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        this.skip();
      }
    },
  });

  if (!foundReturn) return code;

  let label = "__eff";
  let idx = 1;
  while (usedLabels.has(label)) {
    label = `__eff${idx++}`;
  }

  walk(ast, {
    enter(node: any) {
      if (node.type === "ReturnStatement") {
        if (node.argument) {
          this.replace(
            b.block([b.exprStmt(node.argument, node.loc), b.brk(label)]) as any,
          );
        } else {
          this.replace(b.brk(label) as any);
        }
        this.skip();
        return;
      }
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        this.skip();
      }
    },
  });

  const labeled = {
    type: "LabeledStatement",
    label: b.id(label),
    body: ast,
  };
  return printExpr(labeled);
}

/**
 * Pure AST version of `rewriteTopLevelReturnsToBreak`: transforms a `BlockStatement`
 * containing top-level `return` statements into a `LabeledStatement` with `break`,
 * preserving exact original `loc` on every inner statement.
 */
export function rewriteTopLevelReturnsToBreakAst(blockAst: any): any {
  const usedLabels = new Set<string>();
  let foundReturn = false;
  walk(blockAst, {
    enter(node: any) {
      if (node.type === "LabeledStatement" && node.label?.name) {
        usedLabels.add(node.label.name);
      }
      if (node.type === "ReturnStatement") {
        foundReturn = true;
      }
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        this.skip();
      }
    },
  });

  if (!foundReturn) return blockAst;

  let label = "__eff";
  let idx = 1;
  while (usedLabels.has(label)) {
    label = `__eff${idx++}`;
  }

  walk(blockAst, {
    enter(node: any) {
      if (node.type === "ReturnStatement") {
        if (node.argument) {
          this.replace(
            b.block([b.exprStmt(node.argument, node.loc), b.brk(label)]) as any,
          );
        } else {
          this.replace(b.brk(label) as any);
        }
        this.skip();
        return;
      }
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        this.skip();
      }
    },
  });

  return {
    type: "LabeledStatement",
    label: b.id(label),
    body: blockAst,
  };
}

/**
 * Parse a JS expression with `oxc-parser` and return `{ object, property }` if and only if
 * it is a simple non-computed `Identifier.Identifier` member access (e.g. `rows.remove`).
 */
export function extractMemberAccess(
  expr: string,
): { object: string; property: string } | null {
  const res = parseSync("member.js", `(${expr})`, {
    lang: "js",
    sourceType: "script",
  });
  if (res.errors.length > 0 || res.program.body.length !== 1) return null;
  const stmt = res.program.body[0] as any;
  if (stmt.type !== "ExpressionStatement") return null;
  const node = unwrapParens(stmt.expression);
  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.object?.type === "Identifier" &&
    node.property?.type === "Identifier"
  ) {
    return { object: node.object.name, property: node.property.name };
  }
  return null;
}

/**
 * Parse a JS function body and return the first property name in `propNames` that is
 * invoked as `objectName.<prop>(...)` in the AST (ignoring strings and comments).
 */
export function findMemberCall(
  body: string,
  objectName: string,
  propNames: ReadonlySet<string>,
): string | null {
  if (propNames.size === 0) return null;
  const { ast } = parseSnippetWithOxc(body, "body");
  let matched: string | null = null;
  walk(ast, {
    enter(node: any) {
      if (matched !== null) {
        this.skip();
        return;
      }
      if (
        node.type === "CallExpression" &&
        node.callee?.type === "MemberExpression" &&
        !node.callee.computed &&
        node.callee.object?.type === "Identifier" &&
        node.callee.object.name === objectName &&
        node.callee.property?.type === "Identifier" &&
        propNames.has(node.callee.property.name)
      ) {
        matched = node.callee.property.name;
        this.skip();
      }
    },
  });
  return matched;
}
