import { print } from "esrap";
import ts from "esrap/languages/ts";
import { walk } from "estree-walker";
import { parseSync } from "oxc-parser";

export interface SourceLoc {
  source?: string;
  start: { line: number; column: number };
  end: { line: number; column: number };
}

export interface AstNode {
  type: string;
  loc?: SourceLoc | null;
  [key: string]: any;
}

// ============================================================================
// Source Location Mapper (oxc UTF-16 offset -> ESTree 1-based line / 0-based col)
// ============================================================================

export class LineIndex {
  private readonly lineStarts: number[];
  private readonly sourceFile?: string;

  constructor(source: string, sourceFile?: string) {
    this.sourceFile = sourceFile;
    const starts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source.charCodeAt(i) === 10 /* \n */) {
        starts.push(i + 1);
      }
    }
    this.lineStarts = starts;
  }

  positionAt(offset: number): { line: number; column: number } {
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: Math.max(0, offset - starts[lo]) };
  }

  locFor(start: number, end: number): SourceLoc {
    return {
      ...(this.sourceFile ? { source: this.sourceFile } : {}),
      start: this.positionAt(start),
      end: this.positionAt(end),
    };
  }
}

const SKIP_LOC_KEYS = new Set(["type", "start", "end", "loc", "range", "raw"]);

/**
 * Recursively attach ESTree `loc` onto an oxc-parsed AST using a LineIndex
 * and optional base offset in the original source file.
 */
export function attachSourceLocs(
  node: any,
  lineIndex: LineIndex,
  baseOffset = 0,
  snippetOffset = 0,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      attachSourceLocs(node[i], lineIndex, baseOffset, snippetOffset);
    }
    return;
  }
  if (typeof node.start === "number" && typeof node.end === "number") {
    const s = baseOffset + Math.max(0, node.start - snippetOffset);
    const e = baseOffset + Math.max(0, node.end - snippetOffset);
    node.loc = lineIndex.locFor(s, e);
  }
  for (const [k, v] of Object.entries(node)) {
    if (!SKIP_LOC_KEYS.has(k) && v && typeof v === "object") {
      attachSourceLocs(v, lineIndex, baseOffset, snippetOffset);
    }
  }
}

const TS_ONLY_PROPS = [
  "typeAnnotation",
  "typeParameters",
  "typeArguments",
  "returnType",
  "optional",
  "definite",
  "override",
  "readonly",
  "accessibility",
  "decorators",
  "implements",
];

const TS_WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
]);

const TS_REMOVABLE_STMTS = new Set([
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSDeclareFunction",
]);

export function cloneAst<T>(node: T): T {
  return structuredClone(node);
}

/**
 * Clone an oxc-parsed AST node and strip TypeScript-only syntax while preserving
 * exact original ESTree `loc` on every runtime JS node.
 */
export function stripTsFromAst<T extends AstNode>(node: T): T {
  const cloned = structuredClone(node);
  return walk(cloned as any, {
    enter(n: any) {
      if (TS_REMOVABLE_STMTS.has(n.type)) {
        this.remove();
        return;
      }
      if (TS_WRAPPER_TYPES.has(n.type) && n.expression) {
        const inner = n.expression;
        if (!inner.loc && n.loc) inner.loc = n.loc;
        this.replace(inner);
        return;
      }
      for (const prop of TS_ONLY_PROPS) {
        if (prop in n) delete n[prop];
      }
    },
  }) as T;
}

// ============================================================================
// Lightweight ESTree AST Builders
// ============================================================================

export const b = {
  id(name: string, loc?: SourceLoc | null): AstNode {
    return loc ? { type: "Identifier", name, loc } : { type: "Identifier", name };
  },

  lit(value: string | number | boolean | null, loc?: SourceLoc | null): AstNode {
    const node: AstNode =
      typeof value === "string"
        ? { type: "Literal", value, raw: JSON.stringify(value) }
        : { type: "Literal", value };
    if (loc) node.loc = loc;
    return node;
  },

  member(
    object: AstNode,
    property: string | AstNode,
    computed = false,
    loc?: SourceLoc | null,
  ): AstNode {
    const prop =
      typeof property === "string"
        ? computed
          ? b.id(property)
          : b.id(property)
        : property;
    const node: AstNode = {
      type: "MemberExpression",
      object,
      property: prop,
      computed,
      optional: false,
    };
    if (loc) node.loc = loc;
    return node;
  },

  /** Chain dot-member access: memberChain("a", "b", "c") -> a.b.c */
  memberChain(root: string | AstNode, ...props: string[]): AstNode {
    let cur: AstNode = typeof root === "string" ? b.id(root) : root;
    for (const p of props) {
      cur = b.member(cur, p, false);
    }
    return cur;
  },

  /** Computed index access: idx(obj, index) -> obj[index] */
  idx(object: AstNode, index: AstNode | string | number): AstNode {
    const idxNode =
      typeof index === "string"
        ? b.id(index)
        : typeof index === "number"
          ? b.lit(index)
          : index;
    return b.member(object, idxNode, true);
  },

  call(
    callee: AstNode | string,
    args: AstNode[] = [],
    loc?: SourceLoc | null,
  ): AstNode {
    const node: AstNode = {
      type: "CallExpression",
      callee: typeof callee === "string" ? b.id(callee) : callee,
      arguments: args,
      optional: false,
    };
    if (loc) node.loc = loc;
    return node;
  },

  newExpr(callee: AstNode | string, args: AstNode[] = []): AstNode {
    return {
      type: "NewExpression",
      callee: typeof callee === "string" ? b.id(callee) : callee,
      arguments: args,
    };
  },

  binary(
    operator: string,
    left: AstNode,
    right: AstNode,
    loc?: SourceLoc | null,
  ): AstNode {
    const node: AstNode = { type: "BinaryExpression", operator, left, right };
    if (loc) node.loc = loc;
    return node;
  },

  logical(operator: "&&" | "||" | "??", left: AstNode, right: AstNode): AstNode {
    return { type: "LogicalExpression", operator, left, right };
  },

  unary(
    operator: string,
    argument: AstNode,
    prefix = true,
    loc?: SourceLoc | null,
  ): AstNode {
    const node: AstNode = { type: "UnaryExpression", operator, argument, prefix };
    if (loc) node.loc = loc;
    return node;
  },

  cond(
    test: AstNode,
    consequent: AstNode,
    alternate: AstNode,
    loc?: SourceLoc | null,
  ): AstNode {
    const node: AstNode = { type: "ConditionalExpression", test, consequent, alternate };
    if (loc) node.loc = loc;
    return node;
  },

  assign(left: AstNode, right: AstNode, operator = "="): AstNode {
    return { type: "AssignmentExpression", operator, left, right };
  },

  update(operator: "++" | "--", argument: AstNode, prefix = false): AstNode {
    return { type: "UpdateExpression", operator, argument, prefix };
  },

  seq(expressions: AstNode[]): AstNode {
    if (expressions.length === 1) return expressions[0];
    return { type: "SequenceExpression", expressions };
  },

  arrow(
    params: Array<string | AstNode>,
    body: AstNode | AstNode[],
    loc?: SourceLoc | null,
  ): AstNode {
    const node: AstNode = {
      type: "ArrowFunctionExpression",
      params: params.map((p) => (typeof p === "string" ? b.id(p) : p)),
      body: Array.isArray(body) ? b.block(body) : body,
      expression: !Array.isArray(body) && body.type !== "BlockStatement",
      async: false,
    };
    if (loc) node.loc = loc;
    return node;
  },

  obj(properties: Array<[string, AstNode]>): AstNode {
    return {
      type: "ObjectExpression",
      properties: properties.map(([k, v]) => ({
        type: "Property",
        key: b.id(k),
        value: v,
        kind: "init",
        method: false,
        shorthand: false,
        computed: false,
      })),
    };
  },

  arr(elements: Array<AstNode | null>): AstNode {
    return { type: "ArrayExpression", elements };
  },

  varDecl(
    kind: "const" | "let" | "var",
    name: string | AstNode,
    init?: AstNode | null,
    loc?: SourceLoc | null,
  ): AstNode {
    const node: AstNode = {
      type: "VariableDeclaration",
      kind,
      declarations: [
        {
          type: "VariableDeclarator",
          id: typeof name === "string" ? b.id(name) : name,
          init: init ?? null,
        },
      ],
    };
    if (loc) node.loc = loc;
    return node;
  },

  exprStmt(expression: AstNode, loc?: SourceLoc | null): AstNode {
    const node: AstNode = { type: "ExpressionStatement", expression };
    if (loc) node.loc = loc;
    return node;
  },

  block(body: AstNode[], loc?: SourceLoc | null): AstNode {
    const node: AstNode = { type: "BlockStatement", body };
    if (loc) node.loc = loc;
    return node;
  },

  ifStmt(
    test: AstNode,
    consequent: AstNode | AstNode[],
    alternate?: AstNode | AstNode[] | null,
  ): AstNode {
    return {
      type: "IfStatement",
      test,
      consequent: Array.isArray(consequent) ? b.block(consequent) : consequent,
      alternate: alternate
        ? Array.isArray(alternate)
          ? b.block(alternate)
          : alternate
        : null,
    };
  },

  forRange(
    varName: string,
    endExpr: AstNode | string,
    body: AstNode[],
  ): AstNode {
    return {
      type: "ForStatement",
      init: b.varDecl("let", varName, b.lit(0)),
      test: b.binary(
        "<",
        b.id(varName),
        typeof endExpr === "string" ? b.id(endExpr) : endExpr,
      ),
      update: b.update("++", b.id(varName)),
      body: b.block(body),
    };
  },

  forStep(
    varName: string,
    endExpr: AstNode,
    step: number,
    body: AstNode[],
  ): AstNode {
    return {
      type: "ForStatement",
      init: b.varDecl("let", varName, b.lit(0)),
      test: b.binary("<", b.id(varName), endExpr),
      update: b.assign(b.id(varName), b.lit(step), "+="),
      body: b.block(body),
    };
  },

  forOf(varName: string, iterable: AstNode, body: AstNode[]): AstNode {
    return {
      type: "ForOfStatement",
      left: b.varDecl("const", varName),
      right: iterable,
      body: b.block(body),
      await: false,
    };
  },

  whileLoop(test: AstNode, body: AstNode[]): AstNode {
    return {
      type: "WhileStatement",
      test,
      body: b.block(body),
    };
  },

  switchStmt(discriminant: AstNode, cases: AstNode[]): AstNode {
    return {
      type: "SwitchStatement",
      discriminant,
      cases,
    };
  },

  switchCase(test: AstNode | null, consequent: AstNode[]): AstNode {
    return {
      type: "SwitchCase",
      test,
      consequent,
    };
  },

  /** Fold binary operator over 1+ nodes */
  foldBinary(operator: string, nodes: AstNode[]): AstNode {
    let acc = nodes[0];
    for (let i = 1; i < nodes.length; i++) {
      acc = b.binary(operator, acc, nodes[i]);
    }
    return acc;
  },

  /** Fold logical operator over 1+ nodes */
  foldLogical(operator: "&&" | "||", nodes: AstNode[]): AstNode {
    let acc = nodes[0];
    for (let i = 1; i < nodes.length; i++) {
      acc = b.logical(operator, acc, nodes[i]);
    }
    return acc;
  },

  ret(argument?: AstNode | null): AstNode {
    return { type: "ReturnStatement", argument: argument ?? null };
  },

  cont(): AstNode {
    return { type: "ContinueStatement", label: null };
  },

  brk(label?: string): AstNode {
    return { type: "BreakStatement", label: label ? b.id(label) : null };
  },

  fnDecl(
    name: string,
    params: Array<string | AstNode>,
    body: AstNode[],
  ): AstNode {
    return {
      type: "FunctionDeclaration",
      id: b.id(name),
      params: params.map((p) => (typeof p === "string" ? b.id(p) : p)),
      body: b.block(body),
      generator: false,
      async: false,
    };
  },

  exportDecl(declaration: AstNode): AstNode {
    return {
      type: "ExportNamedDeclaration",
      declaration,
      specifiers: [],
      source: null,
    };
  },

  importDecl(specifier: string, names: string[]): AstNode {
    return {
      type: "ImportDeclaration",
      specifiers: names.map((n) => ({
        type: "ImportSpecifier",
        imported: b.id(n),
        local: b.id(n),
      })),
      source: b.lit(specifier),
    };
  },

  program(body: AstNode[]): AstNode {
    return {
      type: "Program",
      sourceType: "module",
      body,
    };
  },
};

// ============================================================================
// Parsing Helpers (via oxc-parser) & Printing (via esrap)
// ============================================================================

export function parseJsProgram(code: string): AstNode {
  const res = parseSync("generated.ts", code, {
    lang: "ts",
    sourceType: "module",
  });
  if (res.errors.length > 0) {
    throw new Error(
      `[Levia AST] Failed to parse generated JS: ${res.errors[0].message}\n--- CODE ---\n${code}`,
    );
  }
  return res.program as unknown as AstNode;
}

export function parseJsExpr(code: string): AstNode {
  const wrapped = `(${code})`;
  const res = parseSync("expr.ts", wrapped, {
    lang: "ts",
    sourceType: "module",
  });
  if (res.errors.length > 0) {
    throw new Error(
      `[Levia AST] Failed to parse expression "${code}": ${res.errors[0].message}`,
    );
  }
  const stmt = (res.program as any).body[0];
  let expr = stmt?.expression;
  while (expr?.type === "ParenthesizedExpression") {
    expr = expr.expression;
  }
  return expr as AstNode;
}

export function parseJsStmts(code: string): AstNode[] {
  const res = parseSync("stmts.ts", code, {
    lang: "ts",
    sourceType: "module",
  });
  if (res.errors.length > 0) {
    throw new Error(
      `[Levia AST] Failed to parse statements: ${res.errors[0].message}\n--- CODE ---\n${code}`,
    );
  }
  return ((res.program as any).body ?? []) as AstNode[];
}

const VLQ_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const SOURCE_LINE_STRIDE = 1_000_000;

function encodeVlq(value: number): string {
  let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (vlq > 0);
  return out;
}

function encodeSourceMapMappings(lines: number[][][]): string {
  let prevSrcIdx = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  const encodedLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let prevGenCol = 0;
    const segs: string[] = [];
    for (let j = 0; j < line.length; j++) {
      const seg = line[j];
      let s = encodeVlq(seg[0] - prevGenCol);
      prevGenCol = seg[0];
      if (seg.length >= 4) {
        s += encodeVlq(seg[1] - prevSrcIdx);
        prevSrcIdx = seg[1];
        s += encodeVlq(seg[2] - prevOrigLine);
        prevOrigLine = seg[2];
        s += encodeVlq(seg[3] - prevOrigCol);
        prevOrigCol = seg[3];
      }
      segs.push(s);
    }
    encodedLines.push(segs.join(","));
  }
  return encodedLines.join(";");
}

export function printAst(
  node: AstNode,
  opts?: {
    sourceMapSource?: string;
    sourceMapContent?: string;
    sourceMapSources?: Record<string, string>;
  },
): { code: string; map: any } {
  const sources: string[] = [];
  const sourcesContent: Array<string | null> = [];
  const sourceIndexMap = new Map<string, number>();

  const registerSource = (file: string, content?: string | null): number => {
    const existing = sourceIndexMap.get(file);
    if (existing !== undefined) {
      if (content !== undefined && sourcesContent[existing] === null) {
        sourcesContent[existing] = content;
      }
      return existing;
    }
    const idx = sources.length;
    sourceIndexMap.set(file, idx);
    sources.push(file);
    sourcesContent.push(content ?? null);
    return idx;
  };

  if (opts?.sourceMapSource) {
    registerSource(
      opts.sourceMapSource,
      opts.sourceMapContent ?? opts.sourceMapSources?.[opts.sourceMapSource] ?? null,
    );
  }
  if (opts?.sourceMapSources) {
    for (const [file, content] of Object.entries(opts.sourceMapSources)) {
      registerSource(file, content);
    }
  }

  // Fast path: single-file (or no multi-file sources)
  if (sources.length <= 1) {
    return print(node as any, ts() as any, {
      indent: "  ",
      ...(opts?.sourceMapSource ? { sourceMapSource: opts.sourceMapSource } : {}),
      ...(opts?.sourceMapContent
        ? { sourceMapContent: opts.sourceMapContent }
        : {}),
    });
  }

  // Multi-file V3 SourceMap: pack sourceIndex into loc line numbers across esrap,
  // then unpack into [genCol, sourceIndex, origLine, origCol] and VLQ-encode.
  const restoreList: Array<{ loc: SourceLoc; startLine: number; endLine: number }> = [];
  const seenLocs = new Set<SourceLoc>();

  walk(node as any, {
    enter(cur: any) {
      const loc: SourceLoc | undefined | null = cur?.loc;
      if (
        loc &&
        !seenLocs.has(loc) &&
        typeof loc.start?.line === "number" &&
        typeof loc.end?.line === "number"
      ) {
        seenLocs.add(loc);
        const srcIdx = loc.source ? registerSource(loc.source) : 0;
        if (srcIdx > 0) {
          restoreList.push({
            loc,
            startLine: loc.start.line,
            endLine: loc.end.line,
          });
          loc.start.line = srcIdx * SOURCE_LINE_STRIDE + loc.start.line;
          loc.end.line = srcIdx * SOURCE_LINE_STRIDE + loc.end.line;
        }
      }
    },
  });

  let printed: { code: string; map: any };
  try {
    printed = print(node as any, ts() as any, {
      indent: "  ",
      sourceMapEncodeMappings: false,
    });
  } finally {
    for (let i = 0; i < restoreList.length; i++) {
      const item = restoreList[i];
      item.loc.start.line = item.startLine;
      item.loc.end.line = item.endLine;
    }
  }

  const rawMappings: number[][][] = printed.map.mappings;
  for (let i = 0; i < rawMappings.length; i++) {
    const line = rawMappings[i];
    for (let j = 0; j < line.length; j++) {
      const seg = line[j];
      if (seg.length >= 4 && seg[2] >= SOURCE_LINE_STRIDE) {
        const srcIdx = Math.floor(seg[2] / SOURCE_LINE_STRIDE);
        seg[1] = srcIdx;
        seg[2] = seg[2] - srcIdx * SOURCE_LINE_STRIDE;
      }
    }
  }

  return {
    code: printed.code,
    map: {
      version: 3,
      names: [],
      sources,
      sourcesContent,
      mappings: encodeSourceMapMappings(rawMappings),
    },
  };
}

export function printExpr(node: AstNode): string {
  return print(node as any, ts() as any, { indent: "  " }).code;
}
