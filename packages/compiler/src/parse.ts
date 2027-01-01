import type { AtomicType } from "levia-js";
import { isAtomicExpression, parseTsxModule } from "./ast.js";
import {
  attachSourceLocs,
  b,
  LineIndex,
  stripTsFromAst,
  type AstNode,
  type SourceLoc,
} from "./ast-builder.js";
import type {
  AtomicDeclIR,
  ChildComponentIR,
  ChildPropIR,
  ComponentIR,
  ContextDeclIR,
  ContextProviderIR,
  ContextUseIR,
  EffectDeclIR,
  ForLoopIR,
  HookStepIR,
  HostGuardIR,
  HostNodeIR,
  HostPropBindingIR,
  IfBranchIR,
  InitStepIR,
  ListDeclIR,
  ListFieldIR,
  MemoDeclIR,
  ParsedModule,
  PropTypeInfo,
  RecordDeclIR,
  RecordFieldIR,
  ResourceDeclIR,
  TemplateOrderItemIR,
} from "./ir.js";

const VALID_ATOMIC_TYPES = new Set<string>([
  "bool",
  "i8",
  "u8",
  "i32",
  "u32",
  "f32",
  "i64",
  "u64",
  "f64",
  "string",
]);

function resolveAtomicTypeNode(node: any): AtomicType | undefined {
  if (!node) return undefined;
  if (node.type === "TSNumberKeyword") return "f64";
  if (node.type === "TSBooleanKeyword") return "bool";
  if (node.type === "TSStringKeyword") return "string";
  if (node.type === "TSTypeReference" && node.typeName?.type === "Identifier") {
    const name = node.typeName.name;
    if (VALID_ATOMIC_TYPES.has(name)) return name as AtomicType;
  }
  return undefined;
}

const HOOK_NAMES = new Set([
  "useState",
  "useMemo",
  "useEffect",
  "useList",
  "useResource",
  "useContext",
]);

function extractFlatObjectPattern(
  pattern: any,
  context: string,
): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const prop of pattern.properties ?? []) {
    if (prop.type === "RestElement") {
      throw new Error(
        `[Levia] Rest destructuring (...rest) is not supported in ${context}.`,
      );
    }
    if (prop.type !== "Property" || prop.computed) {
      throw new Error(
        `[Levia] Only plain 1-level object destructuring is supported in ${context}.`,
      );
    }
    if (prop.key?.type !== "Identifier") {
      throw new Error(
        `[Levia] Only identifier property keys are supported in ${context} destructuring.`,
      );
    }
    if (prop.value?.type !== "Identifier") {
      throw new Error(
        `[Levia] Nested destructuring and default values are not supported in ${context} destructuring (got "${prop.key.name}").`,
      );
    }
    mapping[prop.value.name] = prop.key.name;
  }
  return mapping;
}

const WALK_SKIP = new Set(["type", "start", "end", "loc", "range", "raw"]);

function slice(source: string, node: any): string {
  return source.slice(node.start, node.end).trim();
}

function isEventPropName(name: string): boolean {
  return (
    name.length > 2 && name.startsWith("on") && name[2] === name[2].toUpperCase()
  );
}

function unwrapParens(node: any): any {
  let cur = node;
  while (cur?.type === "ParenthesizedExpression") {
    cur = cur.expression;
  }
  return cur;
}

const NUMERIC_ATOMIC_TYPES = new Set<AtomicType>([
  "i8",
  "u8",
  "i32",
  "u32",
  "f32",
  "f64",
]);

interface InferTypeEnv {
  scalarEnv: ReadonlyMap<string, AtomicType>;
  recordEnv: ReadonlyMap<string, readonly RecordFieldIR[]>;
  propsParam: string | undefined;
  propTypes: Record<string, PropTypeInfo> | undefined;
}

function unifyInferredScalars(
  a: AtomicType | null,
  b: AtomicType | null,
): AtomicType | null {
  if (!a || !b) return null;
  if (a === b) return a;
  if (NUMERIC_ATOMIC_TYPES.has(a) && NUMERIC_ATOMIC_TYPES.has(b)) return "f64";
  return null;
}

function inferScalarTypeFromAst(
  node: any,
  env: InferTypeEnv,
): AtomicType | null {
  let cur = unwrapParens(node);
  if (!cur) return null;
  if (cur.type === "TSAsExpression" || cur.type === "TSSatisfiesExpression") {
    const ann = resolveAtomicTypeNode(cur.typeAnnotation);
    if (ann) return ann;
    return inferScalarTypeFromAst(cur.expression, env);
  }
  if (cur.type === "TSNonNullExpression") {
    return inferScalarTypeFromAst(cur.expression, env);
  }
  if (cur.type === "Literal") {
    if (typeof cur.value === "number") return "f64";
    if (typeof cur.value === "string") return "string";
    if (typeof cur.value === "boolean") return "bool";
    if (typeof cur.value === "bigint") return "i64";
    return null;
  }
  if (cur.type === "TemplateLiteral") {
    return "string";
  }
  if (cur.type === "Identifier") {
    return env.scalarEnv.get(cur.name) ?? null;
  }
  if (
    cur.type === "MemberExpression" &&
    !cur.computed &&
    cur.property?.type === "Identifier"
  ) {
    const propName: string = cur.property.name;
    const obj = unwrapParens(cur.object);
    if (obj?.type === "Identifier") {
      if (obj.name === "Math") return "f64";
      if (env.propsParam && obj.name === env.propsParam) {
        return env.propTypes?.[propName]?.scalarType ?? null;
      }
      const rec = env.recordEnv.get(obj.name);
      if (rec) {
        return rec.find((f) => f.name === propName)?.type ?? null;
      }
    }
    if (
      obj?.type === "MemberExpression" &&
      !obj.computed &&
      obj.object?.type === "Identifier" &&
      obj.property?.type === "Identifier" &&
      env.propsParam &&
      obj.object.name === env.propsParam
    ) {
      const recFields = env.propTypes?.[obj.property.name]?.recordFields;
      if (recFields) {
        return recFields.find((f) => f.name === propName)?.type ?? null;
      }
    }
    return null;
  }
  if (cur.type === "UnaryExpression") {
    if (cur.operator === "!") return "bool";
    if (cur.operator === "typeof") return "string";
    if (cur.operator === "-" || cur.operator === "+" || cur.operator === "~") {
      const inner = inferScalarTypeFromAst(cur.argument, env);
      if (inner === "i64" || inner === "u64") return inner;
      return "f64";
    }
    return null;
  }
  if (cur.type === "BinaryExpression") {
    const op: string = cur.operator;
    if (
      op === "===" ||
      op === "!==" ||
      op === "==" ||
      op === "!=" ||
      op === "<" ||
      op === "<=" ||
      op === ">" ||
      op === ">="
    ) {
      return "bool";
    }
    if (
      op === "-" ||
      op === "*" ||
      op === "/" ||
      op === "%" ||
      op === "**" ||
      op === "|" ||
      op === "&" ||
      op === "^" ||
      op === "<<" ||
      op === ">>" ||
      op === ">>>"
    ) {
      const lt = inferScalarTypeFromAst(cur.left, env);
      const rt = inferScalarTypeFromAst(cur.right, env);
      if (lt === "i64" || rt === "i64") return "i64";
      if (lt === "u64" || rt === "u64") return "u64";
      return "f64";
    }
    if (op === "+") {
      const lt = inferScalarTypeFromAst(cur.left, env);
      const rt = inferScalarTypeFromAst(cur.right, env);
      if (lt === "string" || rt === "string") return "string";
      if (lt && rt && NUMERIC_ATOMIC_TYPES.has(lt) && NUMERIC_ATOMIC_TYPES.has(rt)) {
        return "f64";
      }
      if (lt === "i64" && rt === "i64") return "i64";
      if (lt === "u64" && rt === "u64") return "u64";
      return null;
    }
    return null;
  }
  if (cur.type === "LogicalExpression") {
    const lt = inferScalarTypeFromAst(cur.left, env);
    const rt = inferScalarTypeFromAst(cur.right, env);
    return unifyInferredScalars(lt, rt);
  }
  if (cur.type === "ConditionalExpression") {
    const ct = inferScalarTypeFromAst(cur.consequent, env);
    const at = inferScalarTypeFromAst(cur.alternate, env);
    return unifyInferredScalars(ct, at);
  }
  if (cur.type === "CallExpression") {
    const callee = unwrapParens(cur.callee);
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.object?.type === "Identifier" &&
      callee.object.name === "Math"
    ) {
      return "f64";
    }
    if (callee?.type === "Identifier") {
      if (callee.name === "String") return "string";
      if (callee.name === "Number") return "f64";
      if (callee.name === "Boolean") return "bool";
    }
    return null;
  }
  return null;
}

function inferRecordFieldsFromAst(
  node: any,
  env: InferTypeEnv,
): RecordFieldIR[] | null {
  const cur = unwrapParens(node);
  if (!cur) return null;
  if (cur.type === "Identifier") {
    const rec = env.recordEnv.get(cur.name);
    return rec ? [...rec] : null;
  }
  if (
    cur.type === "MemberExpression" &&
    !cur.computed &&
    cur.object?.type === "Identifier" &&
    cur.property?.type === "Identifier" &&
    env.propsParam &&
    cur.object.name === env.propsParam
  ) {
    const rec = env.propTypes?.[cur.property.name]?.recordFields;
    return rec ? [...rec] : null;
  }
  if (cur.type === "ObjectExpression") {
    const props: any[] = cur.properties ?? [];
    if (props.length === 0) return null;
    const fields: RecordFieldIR[] = [];
    for (const p of props) {
      if (p.type !== "Property" || p.computed || p.key?.type !== "Identifier") {
        return null;
      }
      const fType = inferScalarTypeFromAst(p.value, env);
      if (!fType) return null;
      fields.push({ name: p.key.name, type: fType });
    }
    return fields;
  }
  return null;
}

function isJsxNode(node: any): boolean {
  const cur = unwrapParens(node);
  return cur?.type === "JSXElement" || cur?.type === "JSXFragment";
}

function isEmptyJsxBranch(node: any): boolean {
  const cur = unwrapParens(node);
  if (!cur) return false;
  if (cur.type === "Literal" && (cur.value === null || cur.value === false)) {
    return true;
  }
  if (cur.type === "Identifier" && cur.name === "undefined") {
    return true;
  }
  return false;
}

function isConditionalJsxExpr(node: any): boolean {
  const cur = unwrapParens(node);
  if (!cur) return false;
  if (cur.type === "LogicalExpression" && cur.operator === "&&") {
    return isJsxNode(cur.right) || isConditionalJsxExpr(cur.right);
  }
  if (cur.type === "ConditionalExpression") {
    const consValid =
      isJsxNode(cur.consequent) ||
      isConditionalJsxExpr(cur.consequent) ||
      isEmptyJsxBranch(cur.consequent);
    const altValid =
      isJsxNode(cur.alternate) ||
      isConditionalJsxExpr(cur.alternate) ||
      isEmptyJsxBranch(cur.alternate);
    if (!consValid || !altValid) return false;
    return !isEmptyJsxBranch(cur.consequent) || !isEmptyJsxBranch(cur.alternate);
  }
  return false;
}

function containsJsxNode(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsJsxNode);
  if (node.type === "JSXElement" || node.type === "JSXFragment") return true;
  for (const [k, v] of Object.entries(node)) {
    if (!WALK_SKIP.has(k) && containsJsxNode(v)) return true;
  }
  return false;
}

function cleanJsxText(raw: string): string {
  if (!/[\r\n]/.test(raw)) return raw;
  const lines = raw.split(/\r\n|\n|\r/);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (i > 0) line = line.replace(/^[ \t]+/, "");
    if (i < lines.length - 1) line = line.replace(/[ \t]+$/, "");
    if (line.length > 0) kept.push(line);
  }
  return kept.join(" ");
}

function formatTextPartsExpr(
  parts: Array<
    | { kind: "text"; value: string }
    | { kind: "expr"; code: string; ast?: AstNode }
  >,
): string {
  if (parts.length === 1) {
    const p = parts[0];
    return p.kind === "text" ? JSON.stringify(p.value) : p.code;
  }
  return parts
    .map((p) =>
      p.kind === "text"
        ? JSON.stringify(p.value)
        : isAtomicExpression(p.code)
          ? p.code
          : `(${p.code})`,
    )
    .join(" + ");
}

function formatTextPartsAst(
  parts: Array<
    | { kind: "text"; value: string }
    | { kind: "expr"; code: string; ast?: AstNode }
  >,
): AstNode | undefined {
  if (parts.length === 0) return undefined;
  const nodes: AstNode[] = [];
  for (const p of parts) {
    if (p.kind === "text") {
      nodes.push(b.lit(p.value));
    } else if (p.ast) {
      nodes.push(p.ast);
    } else {
      return undefined;
    }
  }
  return b.foldBinary("+", nodes);
}

function extractGenericAtomicType(
  call: any,
  source: string,
  context: string,
): AtomicType {
  const params: any[] = call.typeArguments?.params ?? [];
  if (params.length !== 1) {
    throw new Error(
      `[Levia] ${context} requires an explicit fixed-width scalar generic argument, e.g. ${context.replace("()", "<f32>()")}.`,
    );
  }
  const param = params[0];
  const resolved = resolveAtomicTypeNode(param);
  if (!resolved) {
    const got =
      param?.type === "TSTypeReference" && param.typeName?.type === "Identifier"
        ? param.typeName.name
        : slice(source, param);
    throw new Error(
      `[Levia] Unsupported scalar type "${got}" in ${context}. Expected number, boolean, string, or one of: ${[...VALID_ATOMIC_TYPES].join(", ")}.`,
    );
  }
  return resolved;
}

function resolveTypeMembers(
  typeNode: any,
  types: Map<string, any>,
  seen = new Set<string>(),
): any[] | null {
  if (!typeNode) return null;
  if (typeNode.type === "TSTypeLiteral") {
    return typeNode.members ?? [];
  }
  if (typeNode.type === "TSIntersectionType") {
    const all: any[] = [];
    for (const t of typeNode.types ?? []) {
      const m = resolveTypeMembers(t, types, seen);
      if (m) all.push(...m);
    }
    return all;
  }
  if (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName?.type === "Identifier"
  ) {
    const name = typeNode.typeName.name;
    if (seen.has(name)) return null;
    seen.add(name);
    const decl = types.get(name);
    if (!decl) return null;
    if (decl.type === "TSInterfaceDeclaration") {
      return decl.body?.body ?? [];
    }
    if (decl.type === "TSTypeAliasDeclaration") {
      return resolveTypeMembers(decl.typeAnnotation, types, seen);
    }
  }
  return null;
}

function extractRecordFields(
  typeNode: any,
  source: string,
  types: Map<string, any>,
  context: string,
): RecordFieldIR[] | null {
  const members = resolveTypeMembers(typeNode, types);
  if (!members) return null;
  if (members.length === 0) {
    throw new Error(
      `[Levia] ${context} record type must declare at least 1 field.`,
    );
  }
  const fields: RecordFieldIR[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    if (
      member.type !== "TSPropertySignature" ||
      member.computed ||
      !member.typeAnnotation?.typeAnnotation
    ) {
      throw new Error(
        `[Levia] ${context} record members must be plain typed properties.`,
      );
    }
    if (member.optional) {
      throw new Error(
        `[Levia] ${context} record fields cannot be optional.`,
      );
    }
    if (member.key?.type !== "Identifier") {
      throw new Error(
        `[Levia] ${context} record property keys must be plain identifiers.`,
      );
    }
    const fieldName: string = member.key.name;
    if (seen.has(fieldName)) {
      throw new Error(
        `[Levia] Duplicate record field "${fieldName}" in ${context}.`,
      );
    }
    seen.add(fieldName);
    const fieldTypeNode = member.typeAnnotation.typeAnnotation;
    const resolvedFieldType = resolveAtomicTypeNode(fieldTypeNode);
    if (!resolvedFieldType) {
      throw new Error(
        `[Levia] ${context} record field "${fieldName}" must be a scalar type (number, boolean, string, or fixed-width atomic); 2-level nested objects/arrays are not supported (got "${slice(source, fieldTypeNode)}").`,
      );
    }
    fields.push({ name: fieldName, type: resolvedFieldType });
  }
  return fields;
}

function extractListItemFields(
  call: any,
  source: string,
  types: Map<string, any>,
): ListFieldIR[] {
  const params: any[] = call.typeArguments?.params ?? [];
  if (params.length !== 1) {
    throw new Error(
      `[Levia] useList<T>() requires an explicit struct type argument, e.g. useList<{ label: string }>().`,
    );
  }
  const typeArg = params[0];
  const members = resolveTypeMembers(typeArg, types);
  if (!members) {
    throw new Error(
      `[Levia] useList<T>() requires a fixed-layout struct type, got "${slice(source, typeArg)}".`,
    );
  }

  const fields: ListFieldIR[] = [];

  for (const member of members) {
    if (member.type !== "TSPropertySignature" || !member.typeAnnotation?.typeAnnotation) {
      throw new Error(
        `[Levia] useList<T>() struct members must be plain typed properties.`,
      );
    }
    const fieldName =
      member.key?.type === "Identifier" ? member.key.name : slice(source, member.key);
    const fieldTypeNode = member.typeAnnotation.typeAnnotation;

    if (fieldName === "id") {
      throw new Error(
        `[Levia] useList<T>() automatically provides "id: number"; omit "id" from the item type.`,
      );
    }

    const resolvedFieldType = resolveAtomicTypeNode(fieldTypeNode);
    if (!resolvedFieldType) {
      throw new Error(
        `[Levia] useList<T>() field "${fieldName}" must be a scalar type (number, boolean, string, or fixed-width atomic), got "${slice(source, fieldTypeNode)}".`,
      );
    }
    fields.push({ name: fieldName, type: resolvedFieldType });
  }

  return fields;
}

function checkNoInitialItemIds(expr: any): void {
  const unwrapped = unwrapParens(expr);
  if (unwrapped?.type !== "ArrayExpression") return;
  for (const el of unwrapped.elements ?? []) {
    const item = unwrapParens(el);
    if (item?.type !== "ObjectExpression") continue;
    for (const prop of item.properties ?? []) {
      if (
        prop.type === "Property" &&
        !prop.computed &&
        prop.key?.type === "Identifier" &&
        prop.key.name === "id"
      ) {
        throw new Error(
          `[Levia] useList<T>() initial items must omit "id"; IDs are generated by the framework.`,
        );
      }
    }
  }
}

function extractDepsArray(
  node: any,
  source: string,
  allowedMemberObjects: ReadonlySet<string>,
  context: string,
): string[] {
  const unwrapped = unwrapParens(node);
  if (unwrapped?.type !== "ArrayExpression") {
    throw new Error(
      `[Levia] ${context} requires a static dependency array literal as its 2nd argument, e.g. [a, b].`,
    );
  }

  const seen = new Set<string>();
  const deps: string[] = [];
  for (const el of unwrapped.elements ?? []) {
    const item = unwrapParens(el);
    let depName: string | null = null;
    if (item?.type === "Identifier") {
      depName = item.name;
    } else if (
      item?.type === "MemberExpression" &&
      !item.computed &&
      item.property?.type === "Identifier"
    ) {
      if (item.property.name === "next") {
        throw new Error(
          `[Levia] "${slice(source, item)}" is a staged value and cannot be used as a dependency in ${context}.`,
        );
      }
      if (
        item.object?.type === "Identifier" &&
        allowedMemberObjects.has(item.object.name)
      ) {
        depName = `${item.object.name}.${item.property.name}`;
      } else if (
        item.object?.type === "MemberExpression" &&
        !item.object.computed &&
        item.object.object?.type === "Identifier" &&
        item.object.property?.type === "Identifier" &&
        allowedMemberObjects.has(item.object.object.name)
      ) {
        depName = `${item.object.object.name}.${item.object.property.name}.${item.property.name}`;
      }
    }
    if (!depName) {
      throw new Error(
        `[Levia] ${context} dependency array must contain only reactive identifiers or atomic props, got "${item ? slice(source, item) : "empty"}".`,
      );
    }
    if (!seen.has(depName)) {
      seen.add(depName);
      deps.push(depName);
    }
  }
  if (deps.length === 0) {
    throw new Error(
      `[Levia] ${context} requires non-empty reactive dependencies. Move one-time work to the component body.`,
    );
  }
  return deps;
}

function assertNoNestedHooks(
  node: any,
  scopeName: string,
  allowedCall?: any,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoNestedHooks(item, scopeName, allowedCall);
    return;
  }
  if (
    node !== allowedCall &&
    node.type === "CallExpression" &&
    node.callee?.type === "Identifier" &&
    HOOK_NAMES.has(node.callee.name)
  ) {
    throw new Error(
      `[Levia] Rules of Hooks violation: ${node.callee.name}() must be called at the top level of "${scopeName}".`,
    );
  }
  for (const [k, v] of Object.entries(node)) {
    if (!WALK_SKIP.has(k)) assertNoNestedHooks(v, scopeName, allowedCall);
  }
}

function assertNoEarlyReturns(node: any): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoEarlyReturns(item);
    return;
  }
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return;
  }
  if (node.type === "ReturnStatement") {
    throw new Error(
      "[Levia] Component early return is forbidden. Only the final JSX return statement is allowed.",
    );
  }
  for (const [k, v] of Object.entries(node)) {
    if (!WALK_SKIP.has(k)) assertNoEarlyReturns(v);
  }
}

function extractFunctionExpr(fnNode: any, source: string): string {
  const unwrapped = unwrapParens(fnNode);
  if (
    unwrapped?.type !== "ArrowFunctionExpression" &&
    unwrapped?.type !== "FunctionExpression"
  ) {
    throw new Error(
      "[Levia] useMemo<T>() requires an arrow or function callback.",
    );
  }
  const body = unwrapped.body;
  if (body.type !== "BlockStatement") {
    return slice(source, body);
  }
  if (
    body.body.length === 1 &&
    body.body[0].type === "ReturnStatement" &&
    body.body[0].argument
  ) {
    return slice(source, body.body[0].argument);
  }
  return `(() => ${slice(source, body)})()`;
}

function extractFunctionExprAst(fnNode: any): AstNode {
  const unwrapped = unwrapParens(fnNode);
  const body = unwrapped.body;
  if (body.type !== "BlockStatement") {
    return stripTsFromAst(body);
  }
  if (
    body.body.length === 1 &&
    body.body[0].type === "ReturnStatement" &&
    body.body[0].argument
  ) {
    return stripTsFromAst(body.body[0].argument);
  }
  return b.call(b.arrow([], stripTsFromAst(body), unwrapped.loc), [], unwrapped.loc);
}

function extractCallbackBody(
  fnNode: any,
  source: string,
  context: string,
): string {
  const unwrapped = unwrapParens(fnNode);
  if (
    unwrapped?.type !== "ArrowFunctionExpression" &&
    unwrapped?.type !== "FunctionExpression"
  ) {
    throw new Error(
      `[Levia] ${context} requires an arrow or function callback.`,
    );
  }
  const body = unwrapped.body;
  if (body.type === "BlockStatement") {
    return source.slice(body.start + 1, body.end - 1).trim();
  }
  return `${slice(source, body)};`;
}

function extractCallbackBodyAst(fnNode: any): AstNode {
  const unwrapped = unwrapParens(fnNode);
  const body = unwrapped.body;
  if (body.type === "BlockStatement") {
    return stripTsFromAst(body);
  }
  const expr = stripTsFromAst(body);
  return b.block([b.exprStmt(expr, expr.loc)], expr.loc);
}

function extractResourceDecl(
  callExpr: any,
  source: string,
  name?: string,
): ResourceDeclIR {
  const args: any[] = callExpr.arguments ?? [];
  if (args.length !== 2) {
    throw new Error(
      "[Levia] useResource(create, dispose) requires 2 arguments: create and dispose callbacks.",
    );
  }

  const createArg = unwrapParens(args[0]);
  if (
    createArg?.type !== "ArrowFunctionExpression" &&
    createArg?.type !== "FunctionExpression"
  ) {
    throw new Error(
      "[Levia] useResource() create argument must be an arrow or function callback.",
    );
  }
  const createKind: "expr" | "body" =
    createArg.body.type === "BlockStatement" ? "body" : "expr";
  const createCode =
    createKind === "body"
      ? source.slice(createArg.body.start + 1, createArg.body.end - 1).trim()
      : slice(source, createArg.body);
  const createAst: AstNode =
    createKind === "body"
      ? stripTsFromAst(createArg.body)
      : stripTsFromAst(createArg.body);

  const disposeArg = unwrapParens(args[1]);
  let disposeParam: string | undefined;
  let disposeBody: string;
  let disposeAst: AstNode;
  if (
    disposeArg?.type === "ArrowFunctionExpression" ||
    disposeArg?.type === "FunctionExpression"
  ) {
    const params: any[] = disposeArg.params ?? [];
    if (params.length > 1) {
      throw new Error(
        "[Levia] useResource() dispose callback accepts at most 1 parameter.",
      );
    }
    if (params.length === 1) {
      if (params[0]?.type !== "Identifier") {
        throw new Error(
          "[Levia] useResource() dispose parameter must be a plain identifier.",
        );
      }
      disposeParam = params[0].name;
    }
    disposeBody =
      disposeArg.body.type === "BlockStatement"
        ? source.slice(disposeArg.body.start + 1, disposeArg.body.end - 1).trim()
        : `${slice(source, disposeArg.body)};`;
    disposeAst =
      disposeArg.body.type === "BlockStatement"
        ? stripTsFromAst(disposeArg.body)
        : b.block([b.exprStmt(stripTsFromAst(disposeArg.body), disposeArg.body.loc)], disposeArg.body.loc);
  } else {
    disposeParam = "__res";
    disposeBody = `(${slice(source, disposeArg)})(__res);`;
    disposeAst = b.block([
      b.exprStmt(b.call(stripTsFromAst(disposeArg), [b.id("__res")], disposeArg.loc), disposeArg.loc),
    ], disposeArg.loc);
  }

  return {
    ...(name ? { name } : {}),
    createKind,
    createCode,
    createAst,
    ...(disposeParam ? { disposeParam } : {}),
    disposeBody,
    disposeAst,
  };
}

function collectBindingNames(pattern: any): string[] {
  if (!pattern) return [];
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name];
    case "RestElement":
      return collectBindingNames(pattern.argument);
    case "AssignmentPattern":
      return collectBindingNames(pattern.left);
    case "ArrayPattern":
      return (pattern.elements ?? []).flatMap(collectBindingNames);
    case "ObjectPattern":
      return (pattern.properties ?? []).flatMap((p: any) =>
        collectBindingNames(p.value ?? p.argument),
      );
    default:
      return [];
  }
}

function inspectPropsType(
  typeNode: any,
  types: Map<string, any>,
  source: string,
): Record<string, PropTypeInfo> {
  const info: Record<string, PropTypeInfo> = {};
  if (!typeNode) return info;

  function checkForSourceProp(node: any, visited = new Set<string>()): void {
    if (!node) return;
    if (node.type === "TSTypeReference" && node.typeName?.type === "Identifier") {
      const name = node.typeName.name;
      if (name === "Source" || name === "Atomic") {
        throw new Error(
          "[Levia] Source<T> props are forbidden. Use Reactive<T> for read-only reactive props.",
        );
      }
      if (!visited.has(name)) {
        visited.add(name);
        const decl = types.get(name);
        if (decl?.type === "TSTypeAliasDeclaration") {
          checkForSourceProp(decl.typeAnnotation, visited);
        } else if (decl?.type === "TSInterfaceDeclaration") {
          for (const m of decl.body?.body ?? []) {
            checkForSourceProp(m.typeAnnotation?.typeAnnotation, visited);
          }
        }
      }
    }
    if (node.type === "TSTypeLiteral") {
      for (const m of node.members ?? []) {
        checkForSourceProp(m.typeAnnotation?.typeAnnotation, visited);
      }
    }
    if (node.type === "TSIntersectionType" || node.type === "TSUnionType") {
      for (const t of node.types ?? []) checkForSourceProp(t, visited);
    }
  }

  checkForSourceProp(typeNode);

  const members = resolveTypeMembers(typeNode, types);
  if (!members) return info;

  for (const m of members) {
    if (m.type !== "TSPropertySignature" || m.key?.type !== "Identifier") continue;
    const propName = m.key.name;
    const propType = m.typeAnnotation?.typeAnnotation;
    const typeName =
      propType?.type === "TSTypeReference" &&
      propType.typeName?.type === "Identifier"
        ? propType.typeName.name
        : undefined;
    if (typeName === "Reactive") {
      const typeArgs: any[] = propType.typeArguments?.params ?? [];
      if (typeArgs.length !== 1) {
        throw new Error(
          `[Levia] Reactive<T> on prop "${propName}" requires 1 scalar or 1-level record type argument, e.g. Reactive<i32>.`,
        );
      }
      const arg = typeArgs[0];
      const resolvedArg = resolveAtomicTypeNode(arg);
      if (resolvedArg) {
        info[propName] = {
          name: propName,
          kind: "reactive",
          scalarType: resolvedArg,
        };
      } else {
        const recordFields = extractRecordFields(
          arg,
          source,
          types,
          `Reactive<T> on prop "${propName}"`,
        );
        if (!recordFields) {
          const got =
            arg?.type === "TSTypeReference" && arg.typeName?.type === "Identifier"
              ? arg.typeName.name
              : slice(source, arg);
          throw new Error(
            `[Levia] Unsupported scalar type "${got}" in Reactive<T> for prop "${propName}". Expected a scalar type or 1-level flat record.`,
          );
        }
        info[propName] = {
          name: propName,
          kind: "reactive",
          recordFields,
        };
      }
    } else {
      const resolvedPlain = resolveAtomicTypeNode(propType);
      info[propName] = {
        name: propName,
        kind: "plain",
        ...(resolvedPlain ? { scalarType: resolvedPlain } : {}),
      };
    }
  }

  return info;
}

function validateEffectDeps(
  scope: ComponentIR | ForLoopIR,
  propsParam?: string,
  propsDestructured?: Record<string, string>,
  propTypes?: Record<string, PropTypeInfo>,
  contexts?: readonly ContextUseIR[],
  moduleContexts?: ReadonlyMap<string, ContextDeclIR>,
  inherited: string[] = [],
): void {
  const reactive = new Set(inherited);
  const deferredContextPrefixes = new Set<string>();
  const deferredContextIds = new Set<string>();

  if (propsParam && !propsDestructured && propTypes) {
    for (const [k, info] of Object.entries(propTypes)) {
      if (info.kind === "reactive") {
        reactive.add(`${propsParam}.${k}`);
        if (info.recordFields) {
          for (const f of info.recordFields) {
            reactive.add(`${propsParam}.${k}.${f.name}`);
          }
        }
      }
    }
  }
  if (propsDestructured && propTypes) {
    for (const [localName, propName] of Object.entries(propsDestructured)) {
      const info = propTypes[propName];
      if (info?.kind === "reactive") {
        reactive.add(localName);
        if (info.recordFields) {
          for (const f of info.recordFields) {
            reactive.add(`${localName}.${f.name}`);
          }
        }
      }
    }
  }
  if (contexts) {
    for (const c of contexts) {
      const decl = moduleContexts?.get(c.contextName);
      if (decl) {
        if (c.varName) {
          for (const [k, info] of Object.entries(decl.fields)) {
            if (info.kind === "reactive") {
              reactive.add(`${c.varName}.${k}`);
              if (info.recordFields) {
                for (const f of info.recordFields) {
                  reactive.add(`${c.varName}.${k}.${f.name}`);
                }
              }
            }
          }
        }
        if (c.destructured) {
          for (const [localName, fieldName] of Object.entries(c.destructured)) {
            const info = decl.fields[fieldName];
            if (info?.kind === "reactive") {
              reactive.add(localName);
              if (info.recordFields) {
                for (const f of info.recordFields) {
                  reactive.add(`${localName}.${f.name}`);
                }
              }
            }
          }
        }
      } else {
        // Cross-file context: validated in flattenProgram once all project contexts are loaded
        if (c.varName) deferredContextPrefixes.add(`${c.varName}.`);
        if (c.destructured) {
          for (const localName of Object.keys(c.destructured)) {
            deferredContextIds.add(localName);
            deferredContextPrefixes.add(`${localName}.`);
          }
        }
      }
    }
  }

  for (const step of scope.init ?? []) {
    if (step.kind === "statement") {
      for (const name of step.bindings) {
        reactive.delete(name);
        deferredContextIds.delete(name);
      }
      continue;
    }
    if (step.kind === "effect") {
      const eff = scope.effects[step.index];
      for (const dep of eff.deps) {
        const isDeferred =
          deferredContextIds.has(dep) ||
          [...deferredContextPrefixes].some((p) => dep.startsWith(p));
        if (!reactive.has(dep) && !isDeferred) {
          throw new Error(
            `[Levia] Unknown dependency "${dep}". Only previously declared reactive values (useState, useMemo) or Reactive<T> props are allowed.`,
          );
        }
      }
    }
    if (step.kind === "atomic") {
      reactive.add(scope.atomics[step.index].name);
    } else if (step.kind === "record") {
      const rec = scope.records![step.index];
      reactive.add(rec.name);
      for (const f of rec.fields) {
        reactive.add(`${rec.name}.${f.name}`);
      }
    } else if (step.kind === "memo") {
      const m = scope.memos[step.index];
      reactive.add(m.name);
      if (m.fields) {
        for (const f of m.fields) {
          reactive.add(`${m.name}.${f.name}`);
        }
      }
    }
  }
  for (const loop of scope.loops ?? []) {
    validateEffectDeps(
      loop,
      propsParam,
      propsDestructured,
      propTypes,
      contexts,
      moduleContexts,
      [...reactive].filter((n) => n !== loop.itemName && n !== loop.indexName),
    );
  }
}

function getJsxAttr(attrs: any[], attrName: string): any | undefined {
  for (const prop of attrs) {
    if (
      prop.type === "JSXAttribute" &&
      prop.name?.type === "JSXIdentifier" &&
      prop.name.name === attrName
    ) {
      return prop;
    }
  }
  return undefined;
}

function extractJsxPropValue(attr: any, source: string): string {
  if (!attr.value) return "true";
  if (attr.value.type === "Literal") {
    return JSON.stringify(attr.value.value);
  }
  if (
    attr.value.type === "JSXExpressionContainer" &&
    attr.value.expression &&
    attr.value.expression.type !== "JSXEmptyExpression"
  ) {
    return slice(source, attr.value.expression);
  }
  throw new Error(
    `[Levia] Unsupported JSX attribute initializer for "${attr.name?.name}".`,
  );
}

function extractJsxPropValueAst(attr: any): AstNode {
  if (!attr.value) return b.lit(true, attr.loc);
  if (attr.value.type === "Literal") {
    return b.lit(attr.value.value, attr.value.loc);
  }
  return stripTsFromAst(attr.value.expression);
}

interface RenderCollector {
  hosts: HostNodeIR[];
  children: ChildComponentIR[];
  providers: ContextProviderIR[];
  branches: IfBranchIR[];
  loops: ForLoopIR[];
  templateOrder: TemplateOrderItemIR[];
  lineIndex?: LineIndex;
}

function getCallbackInnerLoc(
  fnNode: any,
  lineIndex?: LineIndex,
): SourceLoc | undefined {
  if (!lineIndex) return undefined;
  const unwrapped = unwrapParens(fnNode);
  if (
    unwrapped?.type === "ArrowFunctionExpression" ||
    unwrapped?.type === "FunctionExpression"
  ) {
    const body = unwrapped.body;
    if (body?.type === "BlockStatement" && body.body?.length > 0) {
      const first = body.body[0];
      if (typeof first.start === "number" && typeof first.end === "number") {
        return lineIndex.locFor(first.start, first.end);
      }
    }
    if (typeof body?.start === "number" && typeof body?.end === "number") {
      return lineIndex.locFor(body.start, body.end);
    }
  }
  if (typeof unwrapped?.start === "number" && typeof unwrapped?.end === "number") {
    return lineIndex.locFor(unwrapped.start, unwrapped.end);
  }
  return undefined;
}

function collectJsxNode(
  node: any,
  source: string,
  scopeName: string,
  out: RenderCollector,
  guard?: HostGuardIR,
  parentHostId?: string,
  providerId?: string,
): void {
  const cur = unwrapParens(node);
  if (!cur) return;

  if (cur.type === "JSXText") {
    const cleaned = cleanJsxText(cur.value);
    if (cleaned.length > 0) {
      const hostIdx = out.hosts.length;
      out.hosts.push({
        id: `host${hostIdx}`,
        tag: "#text",
        ...(parentHostId ? { parentHostId } : {}),
        props: [{ propName: "textContent", expr: JSON.stringify(cleaned) }],
        ...(guard ? { guard } : {}),
      });
      out.templateOrder.push({ kind: "host", index: hostIdx });
    }
    return;
  }

  if (cur.type === "JSXFragment") {
    for (const child of cur.children ?? []) {
      collectJsxNode(child, source, scopeName, out, guard, parentHostId, providerId);
    }
    return;
  }

  if (isConditionalJsxExpr(cur)) {
    const collectBranchTarget = (target: any, branchGuard: HostGuardIR) => {
      const unwrapped = unwrapParens(target);
      if (isEmptyJsxBranch(unwrapped)) return;
      collectJsxNode(unwrapped, source, scopeName, out, branchGuard, parentHostId, providerId);
    };

    if (cur.type === "LogicalExpression" && cur.operator === "&&") {
      const branchId = `__if${out.branches.length}`;
      const branchIdx = out.branches.length;
      out.branches.push({
        id: branchId,
        testExpr: slice(source, cur.left),
        testAst: stripTsFromAst(cur.left),
        hasAlternate: false,
        ...(guard ? { parentGuard: guard } : {}),
      });
      out.templateOrder.push({ kind: "if", index: branchIdx });
      collectBranchTarget(cur.right, { branchId, state: 1 });
      return;
    }

    if (cur.type === "ConditionalExpression") {
      const consEmpty = isEmptyJsxBranch(cur.consequent);
      const altEmpty = isEmptyJsxBranch(cur.alternate);
      const branchId = `__if${out.branches.length}`;
      const branchIdx = out.branches.length;
      if (!consEmpty && altEmpty) {
        out.branches.push({
          id: branchId,
          testExpr: slice(source, cur.test),
          testAst: stripTsFromAst(cur.test),
          hasAlternate: false,
          ...(guard ? { parentGuard: guard } : {}),
        });
        out.templateOrder.push({ kind: "if", index: branchIdx });
        collectBranchTarget(cur.consequent, { branchId, state: 1 });
        return;
      }
      if (consEmpty && !altEmpty) {
        const innerTestAst = stripTsFromAst(cur.test);
        out.branches.push({
          id: branchId,
          testExpr: `!(${slice(source, cur.test)})`,
          testAst: {
            type: "UnaryExpression",
            operator: "!",
            prefix: true,
            argument: innerTestAst,
          },
          hasAlternate: false,
          ...(guard ? { parentGuard: guard } : {}),
        });
        out.templateOrder.push({ kind: "if", index: branchIdx });
        collectBranchTarget(cur.alternate, { branchId, state: 1 });
        return;
      }
      out.branches.push({
        id: branchId,
        testExpr: slice(source, cur.test),
        testAst: stripTsFromAst(cur.test),
        hasAlternate: true,
        ...(guard ? { parentGuard: guard } : {}),
      });
      out.templateOrder.push({ kind: "if", index: branchIdx });
      collectBranchTarget(cur.consequent, { branchId, state: 1 });
      collectBranchTarget(cur.alternate, { branchId, state: 2 });
      return;
    }
  }

  if (cur.type === "JSXExpressionContainer") {
    if (!cur.expression || cur.expression.type === "JSXEmptyExpression") return;
    const inner = unwrapParens(cur.expression);
    if (isJsxNode(inner) || isConditionalJsxExpr(inner)) {
      collectJsxNode(inner, source, scopeName, out, guard, parentHostId, providerId);
      return;
    }
    if (containsJsxNode(inner)) {
      throw new Error(
        `[Levia] Dynamic JSX expression "{${slice(source, inner)}}" is forbidden in "${scopeName}". Use {cond && <A />} or {cond ? <A /> : <B />} for conditionals and <List of={...}> for lists.`,
      );
    }
    const hostIdx = out.hosts.length;
    out.hosts.push({
      id: `host${hostIdx}`,
      tag: "#text",
      ...(parentHostId ? { parentHostId } : {}),
      props: [
        {
          propName: "textContent",
          expr: slice(source, inner),
          exprAst: stripTsFromAst(inner),
          ...(inner.loc ? { loc: inner.loc } : {}),
        },
      ],
      ...(guard ? { guard } : {}),
    });
    out.templateOrder.push({ kind: "host", index: hostIdx });
    return;
  }

  if (cur.type === "JSXElement") {
    const opening = cur.openingElement;
    const tagName = slice(source, opening.name);
    const attrs: any[] = opening.attributes ?? [];
    const jsxChildren: any[] = cur.children ?? [];

    // <Ctx.Provider propA={...} propB={...}>...</Ctx.Provider>
    if (
      opening.name?.type === "JSXMemberExpression" &&
      opening.name.object?.type === "JSXIdentifier" &&
      opening.name.property?.type === "JSXIdentifier" &&
      opening.name.property.name === "Provider"
    ) {
      const contextName: string = opening.name.object.name;
      const props: ChildPropIR[] = [];
      for (const attr of attrs) {
        if (attr.type !== "JSXAttribute" || attr.name?.type !== "JSXIdentifier") {
          throw new Error(
            `[Levia] Spread attributes are not supported on <${tagName}> in "${scopeName}".`,
          );
        }
        const propName = attr.name.name;
        const expr = extractJsxPropValue(attr, source);
        props.push({
          propName,
          expr,
          ...(isEventPropName(propName) ? { isEvent: true } : {}),
        });
      }
      const nextProviderId = `provider${out.providers.length}`;
      out.providers.push({
        id: nextProviderId,
        contextName,
        props,
        ...(guard ? { guard } : {}),
        ...(providerId ? { parentProviderId: providerId } : {}),
      });
      for (const child of jsxChildren) {
        collectJsxNode(child, source, scopeName, out, guard, parentHostId, nextProviderId);
      }
      return;
    }

    if (tagName === "List") {
      const ofAttr = getJsxAttr(attrs, "of");
      if (
        !ofAttr ||
        ofAttr.value?.type !== "JSXExpressionContainer" ||
        !ofAttr.value.expression ||
        ofAttr.value.expression.type === "JSXEmptyExpression"
      ) {
        throw new Error(
          `[Levia] <List> requires an "of={...}" attribute in "${scopeName}".`,
        );
      }

      const nonEmptyChildren = jsxChildren.filter(
        (c) => !(c.type === "JSXText" && c.value.trim().length === 0),
      );
      if (
        nonEmptyChildren.length !== 1 ||
        nonEmptyChildren[0].type !== "JSXExpressionContainer" ||
        !nonEmptyChildren[0].expression
      ) {
        throw new Error(
          `[Levia] <List> must have a single render function child, e.g. <List of={list}>{(item) => <Card ... />}</List>.`,
        );
      }
      const fnExpr = unwrapParens(nonEmptyChildren[0].expression);
      if (
        fnExpr?.type !== "ArrowFunctionExpression" &&
        fnExpr?.type !== "FunctionExpression"
      ) {
        throw new Error(
          `[Levia] <List> child must be an inline arrow or function expression.`,
        );
      }
      const fnParams: any[] = fnExpr.params ?? [];
      if (fnParams.length < 1 || fnParams[0].type !== "Identifier") {
        throw new Error(
          `[Levia] <List> render function must accept an item identifier parameter.`,
        );
      }
      const itemName: string = fnParams[0].name;
      const indexName: string | undefined =
        fnParams.length >= 2 && fnParams[1].type === "Identifier"
          ? fnParams[1].name
          : undefined;

      let bodyJsx: any;
      if (fnExpr.body?.type === "BlockStatement") {
        const stmts: any[] = fnExpr.body.body ?? [];
        if (
          stmts.length !== 1 ||
          stmts[0].type !== "ReturnStatement" ||
          (!isJsxNode(stmts[0].argument) && !isConditionalJsxExpr(stmts[0].argument))
        ) {
          throw new Error(
            `[Levia] <List> render function body must return JSX directly. Move item state into a child component.`,
          );
        }
        bodyJsx = stmts[0].argument;
      } else if (isJsxNode(fnExpr.body) || isConditionalJsxExpr(fnExpr.body)) {
        bodyJsx = fnExpr.body;
      } else {
        throw new Error(
          `[Levia] <List> render function must return JSX directly.`,
        );
      }

      const loopCollector: RenderCollector = {
        hosts: [],
        children: [],
        providers: [],
        branches: [],
        loops: [],
        templateOrder: [],
        lineIndex: out.lineIndex,
      };
      const loopId = `List${out.loops.length}`;
      collectJsxNode(bodyJsx, source, `${scopeName}.${loopId}`, loopCollector);

      const loopIdx = out.loops.length;
      out.loops.push({
        id: loopId,
        itemName,
        ...(indexName ? { indexName } : {}),
        iterableExpr: slice(source, ofAttr.value.expression),
        ...(guard ? { guard } : {}),
        ...(parentHostId ? { parentHostId } : {}),
        ...(providerId ? { providerId } : {}),
        atomics: [],
        memos: [],
        effects: [],
        hosts: loopCollector.hosts,
        ...(loopCollector.children.length > 0
          ? { children: loopCollector.children }
          : {}),
        ...(loopCollector.providers.length > 0
          ? { providers: loopCollector.providers }
          : {}),
        ...(loopCollector.branches.length > 0
          ? { branches: loopCollector.branches }
          : {}),
        ...(loopCollector.loops.length > 0 ? { loops: loopCollector.loops } : {}),
        ...(loopCollector.templateOrder.length > 0
          ? { templateOrder: loopCollector.templateOrder }
          : {}),
      });
      out.templateOrder.push({ kind: "for", index: loopIdx });
      return;
    }

    if (/^[a-z]/.test(tagName)) {
      const props: HostPropBindingIR[] = [];
      for (const attr of attrs) {
        if (attr.type !== "JSXAttribute" || attr.name?.type !== "JSXIdentifier") {
          throw new Error(
            `[Levia] Spread attributes are not supported on <${tagName}> in "${scopeName}".`,
          );
        }
        const propName = attr.name.name;
        const expr = extractJsxPropValue(attr, source);
        const isEv = isEventPropName(propName);
        let propLoc: SourceLoc | undefined;
        if (out.lineIndex) {
          const valNode =
            attr.value?.type === "JSXExpressionContainer"
              ? attr.value.expression
              : attr.value ?? attr;
          propLoc = isEv
            ? getCallbackInnerLoc(valNode, out.lineIndex)
            : typeof valNode?.start === "number" && typeof valNode?.end === "number"
              ? out.lineIndex.locFor(valNode.start, valNode.end)
              : undefined;
        }
        props.push({
          propName,
          expr,
          exprAst: extractJsxPropValueAst(attr),
          ...(isEv ? { isEvent: true } : {}),
          ...(propLoc ? { loc: propLoc } : {}),
        });
      }
      // Fast path: if all non-empty children are pure text / scalar expressions (no elements/components),
      // fold them directly into a single `textContent` prop with zero extra #text host nodes.
      const textParts: Array<
        | { kind: "text"; value: string }
        | { kind: "expr"; code: string; ast?: AstNode }
      > = [];
      let firstTextExprLoc: SourceLoc | undefined;
      let allTextOrScalar = true;
      for (const child of jsxChildren) {
        if (child.type === "JSXText") {
          const cleaned = cleanJsxText(child.value);
          if (cleaned.length > 0) {
            textParts.push({ kind: "text", value: cleaned });
          }
          continue;
        }
        if (child.type === "JSXExpressionContainer") {
          if (!child.expression || child.expression.type === "JSXEmptyExpression") {
            continue;
          }
          const inner = unwrapParens(child.expression);
          if (isJsxNode(inner) || isConditionalJsxExpr(inner)) {
            allTextOrScalar = false;
            break;
          }
          if (containsJsxNode(inner)) {
            throw new Error(
              `[Levia] Dynamic JSX expression "{${slice(source, inner)}}" is forbidden in "${scopeName}". Use {cond && <A />} or {cond ? <A /> : <B />} for conditionals and <List of={...}> for lists.`,
            );
          }
          if (
            !firstTextExprLoc &&
            out.lineIndex &&
            typeof inner?.start === "number" &&
            typeof inner?.end === "number"
          ) {
            firstTextExprLoc = out.lineIndex.locFor(inner.start, inner.end);
          }
          textParts.push({
            kind: "expr",
            code: slice(source, inner),
            ast: stripTsFromAst(inner),
          });
          continue;
        }
        allTextOrScalar = false;
        break;
      }

      if (allTextOrScalar && textParts.length > 0) {
        if (props.some((p) => p.propName === "textContent")) {
          throw new Error(
            `[Levia] <${tagName}> cannot specify both "textContent" prop and text children in "${scopeName}".`,
          );
        }
        const textAst = formatTextPartsAst(textParts);
        props.push({
          propName: "textContent",
          expr: formatTextPartsExpr(textParts),
          ...(textAst ? { exprAst: textAst } : {}),
          ...(firstTextExprLoc ? { loc: firstTextExprLoc } : {}),
        });
      }

      const hostIdx = out.hosts.length;
      const hostId = `host${hostIdx}`;
      out.hosts.push({
        id: hostId,
        ...(tagName !== "host" ? { tag: tagName } : {}),
        ...(parentHostId ? { parentHostId } : {}),
        props,
        ...(guard ? { guard } : {}),
      });
      out.templateOrder.push({ kind: "host", index: hostIdx });

      if (!(allTextOrScalar && textParts.length > 0)) {
        for (const child of jsxChildren) {
          collectJsxNode(child, source, scopeName, out, guard, hostId, providerId);
        }
      }
      return;
    }

    if (/^[A-Z]/.test(tagName)) {
      const props: ChildPropIR[] = [];
      for (const attr of attrs) {
        if (attr.type !== "JSXAttribute" || attr.name?.type !== "JSXIdentifier") {
          throw new Error(
            `[Levia] Spread attributes are not supported on <${tagName}> in "${scopeName}".`,
          );
        }
        const propName = attr.name.name;
        const expr = extractJsxPropValue(attr, source);
        props.push({
          propName,
          expr,
          ...(isEventPropName(propName) ? { isEvent: true } : {}),
        });
      }
      const childIdx = out.children.length;
      out.children.push({
        id: `child${childIdx}`,
        componentName: tagName,
        props,
        ...(guard ? { guard } : {}),
        ...(parentHostId ? { parentHostId } : {}),
        ...(providerId ? { providerId } : {}),
      });
      out.templateOrder.push({ kind: "child", index: childIdx });
      return;
    }

    throw new Error(
      `[Levia] Unsupported intrinsic JSX tag <${tagName}> in "${scopeName}". Use <host>, <List>, or a Levia component.`,
    );
  }
}

function parseComponentFunction(
  source: string,
  fnNode: any,
  types: Map<string, any>,
  moduleContexts: ReadonlyMap<string, ContextDeclIR>,
  filename?: string,
): ComponentIR | null {
  if (!fnNode.id?.name || fnNode.body?.type !== "BlockStatement") return null;
  const stmts: any[] = fnNode.body.body ?? [];
  if (stmts.length === 0) return null;

  const lastStmt = stmts[stmts.length - 1];
  if (
    lastStmt.type !== "ReturnStatement" ||
    !lastStmt.argument ||
    (!isJsxNode(lastStmt.argument) && !isConditionalJsxExpr(lastStmt.argument))
  ) {
    return null;
  }

  const componentName: string = fnNode.id.name;
  let propsParam: string | undefined;
  let propsDestructured: Record<string, string> | undefined;
  let propTypes: Record<string, PropTypeInfo> | undefined;

  const params: any[] = fnNode.params ?? [];
  if (params.length > 0) {
    const p0 = params[0];
    if (p0.type === "Identifier") {
      propsParam = p0.name;
      propTypes = inspectPropsType(p0.typeAnnotation?.typeAnnotation, types, source);
    } else if (p0.type === "ObjectPattern") {
      propsParam = "__props";
      propsDestructured = extractFlatObjectPattern(
        p0,
        `component "${componentName}" props`,
      );
      propTypes = inspectPropsType(p0.typeAnnotation?.typeAnnotation, types, source);
    } else {
      throw new Error(
        `[Levia] Component "${componentName}" props parameter must be a simple identifier or 1-level object destructuring pattern.`,
      );
    }
  }

  const lineIndex = new LineIndex(source, filename);
  const locOf = (node: any) =>
    typeof node?.start === "number" && typeof node?.end === "number"
      ? lineIndex.locFor(node.start, node.end)
      : undefined;

  const atomics: AtomicDeclIR[] = [];
  const records: RecordDeclIR[] = [];
  const memos: MemoDeclIR[] = [];
  const effects: EffectDeclIR[] = [];
  const lists: ListDeclIR[] = [];
  const resources: ResourceDeclIR[] = [];
  const contexts: ContextUseIR[] = [];
  const allowedMemberObjects = new Set<string>();
  if (propsParam && !propsDestructured) {
    allowedMemberObjects.add(propsParam);
  }
  if (propsDestructured && propTypes) {
    for (const [localName, propName] of Object.entries(propsDestructured)) {
      if (propTypes[propName]?.recordFields) {
        allowedMemberObjects.add(localName);
      }
    }
  }
  const pipeline: HookStepIR[] = [];
  const init: InitStepIR[] = [];

  const bodyStmts = stmts.slice(0, -1);

  for (const stmt of bodyStmts) {
    assertNoEarlyReturns(stmt);

    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations ?? []) {
        const initExpr = decl.init;
        if (
          initExpr &&
          initExpr.type === "CallExpression" &&
          initExpr.callee?.type === "Identifier" &&
          HOOK_NAMES.has(initExpr.callee.name)
        ) {
          const callee: string = initExpr.callee.name;
          assertNoNestedHooks(initExpr, componentName, initExpr);

          if (callee === "useState") {
            if (decl.id?.type !== "ArrayPattern") {
              throw new Error(
                "[Levia] useState<T>() must be destructured as [value, setValue], e.g. const [x, setX] = useState<f32>(0).",
              );
            }
            const elems: any[] = decl.id.elements ?? [];
            if (elems.length < 1 || elems.length > 2) {
              throw new Error(
                "[Levia] useState<T>() destructuring must have 1 or 2 elements: const [value, setValue] = useState<T>(initialValue).",
              );
            }
            if (elems[0]?.type !== "Identifier") {
              throw new Error(
                "[Levia] useState<T>() first destructured element must be a plain identifier.",
              );
            }
            if (
              elems.length === 2 &&
              elems[1] !== null &&
              elems[1]?.type !== "Identifier"
            ) {
              throw new Error(
                "[Levia] useState<T>() second destructured element (setter) must be a plain identifier.",
              );
            }
            if ((initExpr.arguments ?? []).length !== 1) {
              throw new Error(
                "[Levia] useState<T>(initialValue) requires 1 argument.",
              );
            }
            const setterName: string | undefined =
              elems[1]?.type === "Identifier" ? elems[1].name : undefined;
            if (setterName && setterName === elems[0].name) {
              throw new Error(
                `[Levia] useState<T>() value and setter cannot share the same name "${setterName}".`,
              );
            }
            const typeArgs: any[] = initExpr.typeArguments?.params ?? [];
            const buildInferEnv = (): InferTypeEnv => {
              const scalarEnv = new Map<string, AtomicType>();
              const recordEnv = new Map<string, readonly RecordFieldIR[]>();
              if (propsDestructured && propTypes) {
                for (const [localName, propKey] of Object.entries(propsDestructured)) {
                  const pt = propTypes[propKey];
                  if (pt?.scalarType) scalarEnv.set(localName, pt.scalarType);
                  if (pt?.recordFields) recordEnv.set(localName, pt.recordFields);
                }
              }
              for (const a of atomics) scalarEnv.set(a.name, a.type);
              for (const r of records) recordEnv.set(r.name, r.fields);
              for (const m of memos) {
                if (m.type) scalarEnv.set(m.name, m.type);
                if (m.fields) recordEnv.set(m.name, m.fields);
              }
              return { scalarEnv, recordEnv, propsParam, propTypes };
            };

            let scalarType: AtomicType | null = null;
            let inferredFields: RecordFieldIR[] | null = null;
            if (typeArgs.length === 1) {
              const typeArg = typeArgs[0];
              scalarType = resolveAtomicTypeNode(typeArg) ?? null;
              if (!scalarType) {
                inferredFields = extractRecordFields(
                  typeArg,
                  source,
                  types,
                  "useState()",
                );
                if (!inferredFields) {
                  const got =
                    typeArg?.type === "TSTypeReference" &&
                    typeArg.typeName?.type === "Identifier"
                      ? typeArg.typeName.name
                      : slice(source, typeArg);
                  throw new Error(
                    `[Levia] Unsupported type "${got}" in useState(). Expected a scalar type (${[...VALID_ATOMIC_TYPES].join(", ")}, number, boolean, string) or a 1-level flat record object.`,
                  );
                }
              }
            } else if (typeArgs.length === 0) {
              const env = buildInferEnv();
              scalarType = inferScalarTypeFromAst(initExpr.arguments[0], env);
              if (!scalarType) {
                inferredFields = inferRecordFieldsFromAst(initExpr.arguments[0], env);
              }
              if (!scalarType && !inferredFields) {
                throw new Error(
                  `[Levia] Could not infer type for useState(${slice(source, initExpr.arguments[0])}). Pass an explicit generic argument, e.g. useState<number>(...) or useState<{ x: number }>(...).`,
                );
              }
            } else {
              throw new Error(
                `[Levia] useState() accepts at most 1 generic argument.`,
              );
            }

            if (scalarType) {
              init.push({ kind: "atomic", index: atomics.length });
              atomics.push({
                name: elems[0].name,
                ...(setterName ? { setterName } : {}),
                type: scalarType,
                initExpr: slice(source, initExpr.arguments[0]),
                initAst: stripTsFromAst(initExpr.arguments[0]),
                loc: locOf(initExpr),
              });
            } else if (inferredFields) {
              init.push({ kind: "record", index: records.length });
              records.push({
                name: elems[0].name,
                ...(setterName ? { setterName } : {}),
                fields: inferredFields,
                initExpr: slice(source, initExpr.arguments[0]),
                initAst: stripTsFromAst(initExpr.arguments[0]),
                loc: locOf(initExpr),
              });
              allowedMemberObjects.add(elems[0].name);
            }
            continue;
          }

          if (callee === "useMemo") {
            if (decl.id?.type !== "Identifier") {
              throw new Error(
                "[Levia] useMemo<T>() must be assigned to a plain identifier.",
              );
            }
            if ((initExpr.arguments ?? []).length !== 1) {
              throw new Error(
                "[Levia] useMemo<T>(fn) takes only 1 argument; dependencies are collected automatically.",
              );
            }
            const typeArgs: any[] = initExpr.typeArguments?.params ?? [];
            const memoExpr = extractFunctionExpr(initExpr.arguments[0], source);
            const memoExprAst = extractFunctionExprAst(initExpr.arguments[0]);
            const memoLoc =
              getCallbackInnerLoc(initExpr.arguments[0], lineIndex) ??
              locOf(initExpr);

            let scalarType: AtomicType | null = null;
            let inferredFields: RecordFieldIR[] | null = null;
            if (typeArgs.length === 1) {
              const typeArg = typeArgs[0];
              scalarType = resolveAtomicTypeNode(typeArg) ?? null;
              if (!scalarType) {
                inferredFields = extractRecordFields(
                  typeArg,
                  source,
                  types,
                  "useMemo()",
                );
                if (!inferredFields) {
                  const got =
                    typeArg?.type === "TSTypeReference" &&
                    typeArg.typeName?.type === "Identifier"
                      ? typeArg.typeName.name
                      : slice(source, typeArg);
                  throw new Error(
                    `[Levia] Unsupported type "${got}" in useMemo(). Expected a scalar type (${[...VALID_ATOMIC_TYPES].join(", ")}, number, boolean, string) or a 1-level flat record object.`,
                  );
                }
              }
            } else if (typeArgs.length === 0) {
              const scalarEnv = new Map<string, AtomicType>();
              const recordEnv = new Map<string, readonly RecordFieldIR[]>();
              if (propsDestructured && propTypes) {
                for (const [localName, propKey] of Object.entries(propsDestructured)) {
                  const pt = propTypes[propKey];
                  if (pt?.scalarType) scalarEnv.set(localName, pt.scalarType);
                  if (pt?.recordFields) recordEnv.set(localName, pt.recordFields);
                }
              }
              for (const a of atomics) scalarEnv.set(a.name, a.type);
              for (const r of records) recordEnv.set(r.name, r.fields);
              for (const m of memos) {
                if (m.type) scalarEnv.set(m.name, m.type);
                if (m.fields) recordEnv.set(m.name, m.fields);
              }
              const env: InferTypeEnv = {
                scalarEnv,
                recordEnv,
                propsParam,
                propTypes,
              };
              scalarType = inferScalarTypeFromAst(memoExprAst, env);
              if (!scalarType) {
                inferredFields = inferRecordFieldsFromAst(memoExprAst, env);
              }
              if (!scalarType && !inferredFields) {
                throw new Error(
                  `[Levia] Could not infer return type for useMemo(() => ${memoExpr}). Pass an explicit generic argument, e.g. useMemo<number>(() => ...).`,
                );
              }
            } else {
              throw new Error(
                `[Levia] useMemo() accepts at most 1 generic argument.`,
              );
            }

            init.push({ kind: "memo", index: memos.length });
            if (scalarType) {
              memos.push({
                name: decl.id.name,
                type: scalarType,
                expr: memoExpr,
                exprAst: memoExprAst,
                deps: [],
                loc: memoLoc,
              });
            } else if (inferredFields) {
              memos.push({
                name: decl.id.name,
                fields: inferredFields,
                expr: memoExpr,
                exprAst: memoExprAst,
                deps: [],
                loc: memoLoc,
              });
              allowedMemberObjects.add(decl.id.name);
            }
            pipeline.push({ kind: "memo", index: memos.length - 1 });
            continue;
          }

          if (callee === "useList") {
            if (decl.id?.type !== "Identifier") {
              throw new Error(
                "[Levia] useList<T>() must be assigned to a plain identifier.",
              );
            }
            if ((initExpr.arguments ?? []).length > 1) {
              throw new Error(
                "[Levia] useList<T>(initialItems?) accepts at most 1 argument.",
              );
            }
            const fields = extractListItemFields(initExpr, source, types);
            let initialItemsExpr: string | undefined;
            if ((initExpr.arguments ?? []).length === 1) {
              checkNoInitialItemIds(initExpr.arguments[0]);
              initialItemsExpr = slice(source, initExpr.arguments[0]);
            }
            init.push({ kind: "list", index: lists.length });
            lists.push({
              name: decl.id.name,
              fields,
              ...(initialItemsExpr !== undefined ? { initialItemsExpr } : {}),
            });
            continue;
          }

          if (callee === "useResource") {
            if (stmt.kind !== "const") {
              throw new Error(
                "[Levia] useResource() must be assigned to a const binding.",
              );
            }
            if (decl.id?.type !== "Identifier") {
              throw new Error(
                "[Levia] useResource() must be assigned to a plain identifier, e.g. const res = useResource(create, dispose).",
              );
            }
            init.push({ kind: "resource", index: resources.length });
            resources.push(extractResourceDecl(initExpr, source, decl.id.name));
            continue;
          }

          if (callee === "useContext") {
            if (stmt.kind !== "const") {
              throw new Error(
                "[Levia] useContext() must be assigned to a const binding.",
              );
            }
            const args: any[] = initExpr.arguments ?? [];
            if (args.length !== 1 || args[0]?.type !== "Identifier") {
              throw new Error(
                "[Levia] useContext(Ctx) requires 1 static Context identifier argument.",
              );
            }
            const contextName: string = args[0].name;
            if (decl.id?.type === "Identifier") {
              contexts.push({ contextName, varName: decl.id.name });
              allowedMemberObjects.add(decl.id.name);
            } else if (decl.id?.type === "ObjectPattern") {
              const destructured = extractFlatObjectPattern(
                decl.id,
                `useContext(${contextName})`,
              );
              contexts.push({ contextName, destructured });
              for (const localName of Object.keys(destructured)) {
                allowedMemberObjects.add(localName);
              }
            } else {
              throw new Error(
                "[Levia] useContext() must be assigned to an identifier or 1-level object destructuring pattern.",
              );
            }
            continue;
          }

          throw new Error(`[Levia] ${callee}() cannot be assigned to a variable.`);
        }

        assertNoNestedHooks(decl.init, componentName);
        init.push({
          kind: "statement",
          code: `${stmt.kind} ${slice(source, decl)};`,
          bindings: collectBindingNames(decl.id),
          mutable: stmt.kind !== "const",
        });
      }
      continue;
    }

    if (stmt.type === "ExpressionStatement") {
      const expr = stmt.expression;
      if (
        expr?.type === "CallExpression" &&
        expr.callee?.type === "Identifier" &&
        HOOK_NAMES.has(expr.callee.name)
      ) {
        const callee: string = expr.callee.name;
        assertNoNestedHooks(expr, componentName, expr);

        if (callee === "useEffect") {
          if ((expr.arguments ?? []).length !== 2) {
            throw new Error(
              "[Levia] useEffect(fn, deps) requires 2 arguments: callback and dependency array.",
            );
          }
          const deps = extractDepsArray(
            expr.arguments[1],
            source,
            allowedMemberObjects,
            "useEffect()",
          );
          init.push({ kind: "effect", index: effects.length });
          effects.push({
            body: extractCallbackBody(expr.arguments[0], source, "useEffect()"),
            bodyAst: extractCallbackBodyAst(expr.arguments[0]),
            deps,
            loc: getCallbackInnerLoc(expr.arguments[0], lineIndex) ?? locOf(expr),
          });
          pipeline.push({ kind: "effect", index: effects.length - 1 });
          continue;
        }

        if (callee === "useResource") {
          init.push({ kind: "resource", index: resources.length });
          resources.push(extractResourceDecl(expr, source));
          continue;
        }

        throw new Error(
          `[Levia] ${callee}() return value must be assigned to a variable.`,
        );
      }
    }

    assertNoNestedHooks(stmt, componentName);
    const bindings: string[] = [];
    if (
      (stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") &&
      stmt.id?.name
    ) {
      bindings.push(stmt.id.name);
    }
    init.push({
      kind: "statement",
      code: slice(source, stmt),
      bindings,
    });
  }

  assertNoNestedHooks(lastStmt.argument, componentName);
  const renderOut: RenderCollector = {
    hosts: [],
    children: [],
    providers: [],
    branches: [],
    loops: [],
    templateOrder: [],
    lineIndex,
  };
  collectJsxNode(lastStmt.argument, source, componentName, renderOut);

  const ir: ComponentIR = {
    name: componentName,
    ...(filename ? { sourceFile: filename } : {}),
    loc: locOf(fnNode),
    returnLoc: locOf(lastStmt),
    ...(propsParam ? { propsParam } : {}),
    ...(propsDestructured ? { propsDestructured } : {}),
    ...(propTypes && Object.keys(propTypes).length > 0 ? { propTypes } : {}),
    ...(contexts.length > 0 ? { contexts } : {}),
    atomics,
    ...(records.length > 0 ? { records } : {}),
    memos,
    effects,
    ...(lists.length > 0 ? { lists } : {}),
    ...(resources.length > 0 ? { resources } : {}),
    hosts: renderOut.hosts,
    ...(renderOut.children.length > 0 ? { children: renderOut.children } : {}),
    ...(renderOut.providers.length > 0 ? { providers: renderOut.providers } : {}),
    ...(renderOut.branches.length > 0 ? { branches: renderOut.branches } : {}),
    ...(renderOut.loops.length > 0 ? { loops: renderOut.loops } : {}),
    ...(renderOut.templateOrder.length > 0
      ? { templateOrder: renderOut.templateOrder }
      : {}),
    pipeline,
    init,
  };

  validateEffectDeps(
    ir,
    propsParam,
    propsDestructured,
    propTypes,
    contexts,
    moduleContexts,
  );
  return ir;
}

const COMPILE_TIME_RUNTIME_EXPORTS = new Set([
  "useState",
  "useMemo",
  "useEffect",
  "useList",
  "useResource",
  "createContext",
  "useContext",
  "List",
]);

function tryParseContextDecl(
  decl: any,
  types: Map<string, any>,
  source: string,
): ContextDeclIR | null {
  if (decl?.type !== "VariableDeclaration") return null;
  const decls: any[] = decl.declarations ?? [];
  if (decls.length !== 1) return null;
  const d = decls[0];
  const initExpr = d.init;
  if (
    initExpr?.type !== "CallExpression" ||
    initExpr.callee?.type !== "Identifier" ||
    initExpr.callee.name !== "createContext"
  ) {
    return null;
  }
  if (decl.kind !== "const" || d.id?.type !== "Identifier") {
    throw new Error(
      "[Levia] createContext<T>() must be assigned to a top-level const identifier, e.g. const ThemeCtx = createContext<{ ... }>().",
    );
  }
  if ((initExpr.arguments ?? []).length > 0) {
    throw new Error(
      `[Levia] createContext<T>() for "${d.id.name}" takes no runtime arguments. Provide values via <${d.id.name}.Provider ...>.`,
    );
  }
  const typeParams: any[] = initExpr.typeArguments?.params ?? [];
  if (typeParams.length !== 1) {
    throw new Error(
      `[Levia] createContext<T>() for "${d.id.name}" requires 1 object type argument, e.g. createContext<{ color: Reactive<string>; fontSize: number }>().`,
    );
  }
  const members = resolveTypeMembers(typeParams[0], types);
  if (!members) {
    throw new Error(
      `[Levia] createContext<T>() for "${d.id.name}" requires a 1-level object type argument.`,
    );
  }
  const fields = inspectPropsType(typeParams[0], types, source);
  return { name: d.id.name, fields };
}

export function parseModule(source: string, filename: string): ParsedModule {
  if (!filename) {
    throw new Error("[Levia] filename must be a non-empty string.");
  }

  const program = parseTsxModule(source, filename);
  attachSourceLocs(program, new LineIndex(source, filename));
  const types = new Map<string, any>();
  const contexts: ContextDeclIR[] = [];
  const moduleContexts = new Map<string, ContextDeclIR>();
  const contextStmtSet = new Set<any>();

  for (const stmt of program.body ?? []) {
    const node =
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration"
        ? stmt.declaration
        : stmt;
    if (
      node &&
      (node.type === "TSInterfaceDeclaration" ||
        node.type === "TSTypeAliasDeclaration") &&
      node.id?.name
    ) {
      types.set(node.id.name, node);
    }
  }

  // Pass 1: collect top-level createContext<T>() declarations before parsing components
  for (const stmt of program.body ?? []) {
    const decl =
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration"
        ? stmt.declaration
        : stmt;
    const ctxDecl = tryParseContextDecl(decl, types, source);
    if (ctxDecl) {
      contexts.push(ctxDecl);
      moduleContexts.set(ctxDecl.name, ctxDecl);
      contextStmtSet.add(stmt);
    }
  }

  const components: ComponentIR[] = [];
  const moduleStatements: string[] = [];
  const relativeImportStatements: Array<{
    spec: string;
    code: string;
    sourceStart: number;
    sourceEnd: number;
  }> = [];
  const extraRuntimeImports: string[] = [];

  for (const stmt of program.body ?? []) {
    if (contextStmtSet.has(stmt)) continue;

    const decl =
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration"
        ? stmt.declaration
        : stmt;

    if (decl?.type === "FunctionDeclaration") {
      const ir = parseComponentFunction(
        source,
        decl,
        types,
        moduleContexts,
        filename,
      );
      if (ir) {
        components.push(ir);
        continue;
      }
    }

    if (stmt.type === "ImportDeclaration") {
      const spec = stmt.source?.value;
      if (spec === "levia-js") {
        for (const s of stmt.specifiers ?? []) {
          if (
            s.type === "ImportSpecifier" &&
            s.importKind !== "type" &&
            stmt.importKind !== "type" &&
            s.imported?.type === "Identifier" &&
            !COMPILE_TIME_RUNTIME_EXPORTS.has(s.imported.name)
          ) {
            extraRuntimeImports.push(s.imported.name);
          }
        }
        continue;
      }
      if (typeof spec === "string" && spec.startsWith(".")) {
        if (stmt.importKind === "type") continue;
        relativeImportStatements.push({
          spec,
          code: slice(source, stmt),
          sourceStart: stmt.source.start - stmt.start,
          sourceEnd: stmt.source.end - stmt.start,
        });
        continue;
      }
    }

    moduleStatements.push(slice(source, stmt));
  }

  return {
    filename,
    source,
    components,
    ...(contexts.length > 0 ? { contexts } : {}),
    moduleStatements,
    relativeImports: relativeImportStatements.map((r) => r.spec),
    relativeImportStatements,
    extraRuntimeImports,
  };
}

export function parseTsxToIR(
  source: string,
  filename = "component.tsx",
): ComponentIR[] {
  return parseModule(source, filename).components;
}

/** @deprecated Alias kept for transition; use parseTsxToIR */
export const parseTsrxToIR = parseTsxToIR;

export { compile, compileProject, compileProjectFromLoader } from "./project.js";
