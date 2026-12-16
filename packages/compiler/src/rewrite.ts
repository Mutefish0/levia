import { analyze, type Scope } from "periscopic";
import isReference from "is-reference";
import { walk } from "estree-walker";

export type WriteContext = "pipeline" | "external";
export type NextPolicy = "callback" | "init" | "readonly";

export interface ReactiveRewriteOptions {
  /** 外层作用域中所有响应式变量名（useSource / useMemo / Reactive<T> props） */
  reactiveVars: ReadonlySet<string>;
  /** 只读响应式变量名（如 useMemo、原子 prop），禁止读写 .next 或调用 .update */
  readonlyVars?: ReadonlySet<string>;
  /**
   * reactiveVars 所属的 periscopic Scope：
   * - 传入 null / "external"（默认）：分析独立子树，reactiveVars 声明在子树外部
   * - 传入 "root" 或组件根 Scope：分析完整组件体
   */
  reactiveOwnerScope?: "external" | "root" | Scope | null;
  /** 根节点处的初始写入上下文（useEffect 顶层为 "pipeline"，事件/外部回调为 "external"） */
  initialWriteContext?: WriteContext;
  /**
   * .next / .update 访问策略：
   * - "callback"（默认）：顶层及嵌套回调均允许写入 .next / .update
   * - "init"：顶层禁止读写 .next / .update，但允许在嵌套回调（登记的事件/定时器）中使用
   * - "readonly"：任意深度均禁止读写 .next / .update（Memo / 模板求值 / useResource dispose）
   */
  nextPolicy?: NextPolicy;
  /** 禁止时的语义说明，用于错误提示 */
  nextPolicyContext?: string;
  /** 若设置，禁止在改写范围内捕获或修改外层可变 let 局部变量 */
  forbidMutableLocalsContext?: string;
  propsName?: string;
  mutableLocals?: ReadonlySet<string>;
  emitField?: (name: string, key: string, nested: boolean) => string | undefined;
  /** 读取已提交的当前值 x */
  emitRead: (name: string, nested: boolean) => string;
  /** 读取当前块已声明权限的暂存值 x.next */
  emitReadNext?: (name: string, nested: boolean) => string;
  /** 生成 x.next = rhs 或 x.next op= rhs 写入代码 */
  emitAssign: (
    name: string,
    operator: string,
    rhsCode: string,
    context: WriteContext,
  ) => string;
  /** 生成 x.update(fn) 增量更新代码 */
  emitUpdateFn?: (
    name: string,
    fnCode: string,
    context: WriteContext,
  ) => string;
}

export interface ReactiveRewriteResult {
  code: string;
  reads: Set<string>;
  writes: Map<string, Set<WriteContext>>;
}

interface Patch {
  start: number;
  end: number;
  replacement: string;
}

const PURE_TS_TYPE_NODES = new Set<string>([
  "TSTypeAnnotation",
  "TSTypeReference",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSDeclareFunction",
  "TSImportType",
  "TSTypeQuery",
  "TSTypeLiteral",
  "TSFunctionType",
  "TSConstructorType",
  "TSTypePredicate",
  "TSMappedType",
  "TSConditionalType",
  "TSIndexedAccessType",
  "TSUnionType",
  "TSIntersectionType",
  "TSTupleType",
  "TSArrayType",
  "TSOptionalType",
  "TSRestType",
  "TSInferType",
  "TSNamedTupleMember",
]);

const FUNCTION_NODES = new Set<string>([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const LOOP_NODES = new Set<string>([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

function collectPatternIdentifiers(pattern: any, out: any[]): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern);
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties ?? []) {
        if (prop.type === "RestElement") {
          collectPatternIdentifiers(prop.argument, out);
        } else if (prop.type === "Property") {
          collectPatternIdentifiers(prop.value, out);
        }
      }
      return;
    case "ArrayPattern":
      for (const elem of pattern.elements ?? []) {
        if (elem) collectPatternIdentifiers(elem, out);
      }
      return;
    case "RestElement":
      collectPatternIdentifiers(pattern.argument, out);
      return;
    case "AssignmentPattern":
      collectPatternIdentifiers(pattern.left, out);
      return;
  }
}

function collectSwitchLexicalNames(switchNode: any): Set<string> {
  const names = new Set<string>();
  for (const c of switchNode.cases ?? []) {
    for (const stmt of c.consequent ?? []) {
      if (
        stmt.type === "VariableDeclaration" &&
        (stmt.kind === "let" || stmt.kind === "const")
      ) {
        const ids: any[] = [];
        for (const decl of stmt.declarations ?? []) {
          collectPatternIdentifiers(decl.id, ids);
        }
        for (const id of ids) names.add(id.name);
      } else if (
        (stmt.type === "FunctionDeclaration" ||
          stmt.type === "ClassDeclaration") &&
        stmt.id?.type === "Identifier"
      ) {
        names.add(stmt.id.name);
      }
    }
  }
  return names;
}

function applyPatches(
  source: string,
  baseOffset: number,
  endOffset: number,
  patches: Patch[],
): string {
  const slice = source.slice(baseOffset, endOffset);
  if (patches.length === 0) return slice;

  patches.sort((a, b) => b.start - a.start);
  let result = slice;
  for (const patch of patches) {
    const relStart = patch.start - baseOffset;
    const relEnd = patch.end - baseOffset;
    result =
      result.slice(0, relStart) + patch.replacement + result.slice(relEnd);
  }
  return result;
}

function isIsolatedBranchBody(node: any, parent: any): boolean {
  if (!parent || node.type === "BlockStatement") return false;
  if (
    parent.type === "IfStatement" &&
    (parent.consequent === node || parent.alternate === node)
  ) {
    return true;
  }
  if (LOOP_NODES.has(parent.type) && parent.body === node) {
    return true;
  }
  return false;
}

export function rewriteScopeAware(
  ast: any,
  source: string,
  options: ReactiveRewriteOptions,
): ReactiveRewriteResult {
  const analyzed = analyze(ast);
  const scopeMap = analyzed.map;
  const reactiveOwnerScope =
    options.reactiveOwnerScope === "root"
      ? (scopeMap.get(ast) ?? analyzed.scope)
      : options.reactiveOwnerScope === "external" ||
          options.reactiveOwnerScope === undefined
        ? null
        : options.reactiveOwnerScope;
  const initialWriteContext: WriteContext =
    options.initialWriteContext ?? "pipeline";
  const nextPolicy: NextPolicy = options.nextPolicy ?? "callback";
  const nextPolicyLabel = options.nextPolicyContext ?? nextPolicy;

  const reads = new Set<string>();
  const writes = new Map<string, Set<WriteContext>>();

  function recordWrite(name: string, ctx: WriteContext): void {
    let set = writes.get(name);
    if (!set) {
      set = new Set<WriteContext>();
      writes.set(name, set);
    }
    set.add(ctx);
  }

  function isReactive(
    name: string,
    scope: Scope,
    extraShadows: ReadonlyArray<ReadonlySet<string>>,
  ): boolean {
    if (!options.reactiveVars.has(name)) return false;
    for (let i = extraShadows.length - 1; i >= 0; i--) {
      if (extraShadows[i].has(name)) return false;
    }
    return scope.find_owner(name) === reactiveOwnerScope;
  }

  function isReactiveMember(
    node: any,
    propName: string,
    scope: Scope,
    extraShadows: ReadonlyArray<ReadonlySet<string>>,
  ): boolean {
    return (
      node?.type === "MemberExpression" &&
      !node.computed &&
      node.object?.type === "Identifier" &&
      node.property?.type === "Identifier" &&
      node.property.name === propName &&
      isReactive(node.object.name, scope, extraShadows)
    );
  }

  function assertCanAccessNext(name: string, fnDepth: number): void {
    if (options.readonlyVars?.has(name)) {
      throw new Error(
        `[Levia Compiler] "${name}" is read-only and has no ".next" handle.`,
      );
    }
    if (nextPolicy === "readonly") {
      throw new Error(
        `[Levia Compiler] Cannot access "${name}.next" in ${nextPolicyLabel}.`,
      );
    }
    if (nextPolicy === "init" && fnDepth === 0) {
      throw new Error(
        `[Levia Compiler] Cannot access "${name}.next" in component initialization. Move state writes into an event, async, or effect callback.`,
      );
    }
  }

  function hasNextReadPermission(
    name: string,
    blockScopes: ReadonlyArray<ReadonlySet<string>>,
    fnBarrierStack: ReadonlyArray<number>,
  ): boolean {
    const barrier = fnBarrierStack[fnBarrierStack.length - 1] ?? 0;
    for (let i = blockScopes.length - 1; i >= barrier; i--) {
      if (blockScopes[i].has(name)) return true;
    }
    return false;
  }

  function walkSubtree(
    subRoot: any,
    startScope: Scope,
    startFnDepth: number,
    startExtraShadows: ReadonlyArray<ReadonlySet<string>>,
    blockScopes: Set<string>[],
    fnBarrierStack: number[],
    patches: Patch[],
  ): void {
    let currentScope = startScope;
    let fnDepth = startFnDepth;
    const scopeStack: Scope[] = [];
    const extraShadows: ReadonlySet<string>[] = [...startExtraShadows];
    const pushedExtraCount: number[] = [];
    const pushedBlockFlags: boolean[] = [];
    const pushedBarrierFlags: boolean[] = [];

    walk(subRoot, {
      enter(node: any, parent: any) {
        if (!node || typeof node.type !== "string") return;

        // 1. 跳过所有纯 TS 类型节点，防止类型名被误改写
        if (PURE_TS_TYPE_NODES.has(node.type)) {
          this.skip();
          return;
        }

        // 2. SwitchStatement: discriminant 属于外层作用域，case 内的 let/const 属于 switch 块作用域
        if (node.type === "SwitchStatement") {
          walkSubtree(
            node.discriminant,
            currentScope,
            fnDepth,
            extraShadows,
            blockScopes,
            fnBarrierStack,
            patches,
          );
          const switchNames = collectSwitchLexicalNames(node);
          const nextExtra =
            switchNames.size > 0
              ? [...extraShadows, switchNames]
              : extraShadows;
          const switchScope = scopeMap.get(node) ?? currentScope;
          for (const c of node.cases ?? []) {
            blockScopes.push(new Set());
            walkSubtree(
              c,
              switchScope,
              fnDepth,
              nextExtra,
              blockScopes,
              fnBarrierStack,
              patches,
            );
            blockScopes.pop();
          }
          this.skip();
          return;
        }

        // 3. 拦截 props 写入（props.x = ... / props.x.next = ...）
        if (
          options.propsName &&
          (node.type === "AssignmentExpression" ||
            node.type === "UpdateExpression")
        ) {
          const target = node.left ?? node.argument;
          const member =
            target?.property?.name === "next" || target?.property?.name === "$"
              ? target.object
              : target;
          const owner = member?.object;
          if (
            owner?.type === "Identifier" &&
            owner.name === options.propsName &&
            !currentScope.find_owner(owner.name)
          ) {
            throw new Error("[Levia] Component props are read-only.");
          }
        }

        // 4. x.update(fn) 增量更新（不授予 .next 读取权限）
        if (
          node.type === "CallExpression" &&
          isReactiveMember(node.callee, "update", currentScope, extraShadows)
        ) {
          const name: string = node.callee.object.name;
          assertCanAccessNext(name, fnDepth);
          if ((node.arguments ?? []).length !== 1) {
            throw new Error(
              `[Levia Compiler] "${name}.update(fn)" requires exactly 1 callback argument.`,
            );
          }
          const arg = node.arguments[0];
          const ctx: WriteContext =
            fnDepth > 0 ? "external" : initialWriteContext;
          const argPatches: Patch[] = [];
          walkSubtree(
            arg,
            currentScope,
            fnDepth,
            extraShadows,
            blockScopes,
            fnBarrierStack,
            argPatches,
          );
          const argCode = applyPatches(source, arg.start, arg.end, argPatches);
          recordWrite(name, ctx);
          if (!options.emitUpdateFn) {
            throw new Error(
              `[Levia Compiler] "${name}.update(fn)" is not supported in this context.`,
            );
          }
          patches.push({
            start: node.start,
            end: node.end,
            replacement: options.emitUpdateFn(name, argCode, ctx),
          });
          this.skip();
          return;
        }

        // 5. 赋值表达式：处理 .next 写入，拦截非法直接赋值与非独立语句赋值
        if (node.type === "AssignmentExpression") {
          if (isReactiveMember(node.left, "$", currentScope, extraShadows)) {
            const name: string = node.left.object.name;
            throw new Error(
              `[Levia Compiler] Legacy "${name}.$" syntax is removed. Use "${name}.next = ..." instead.`,
            );
          }

          if (isReactiveMember(node.left, "next", currentScope, extraShadows)) {
            const name: string = node.left.object.name;
            assertCanAccessNext(name, fnDepth);

            // 必须是独立语句（ExpressionStatement）
            if (parent?.type !== "ExpressionStatement") {
              throw new Error(
                `[Levia Compiler] Assignment to "${name}.next" must be a standalone statement.`,
              );
            }

            // 复合赋值（+= 等）需要先读取暂存值，必须已声明读取权限
            if (
              node.operator !== "=" &&
              !hasNextReadPermission(name, blockScopes, fnBarrierStack)
            ) {
              throw new Error(
                `[Levia Compiler] Cannot use "${name}.next ${node.operator} ..." before assigning to "${name}.next" in the current lexical block.`,
              );
            }

            const ctx: WriteContext =
              fnDepth > 0 ? "external" : initialWriteContext;
            const rhsPatches: Patch[] = [];
            // 先遍历右侧，保证首次赋值右侧不能读取尚未声明的 x.next
            walkSubtree(
              node.right,
              currentScope,
              fnDepth,
              extraShadows,
              blockScopes,
              fnBarrierStack,
              rhsPatches,
            );
            const rhsCode = applyPatches(
              source,
              node.right.start,
              node.right.end,
              rhsPatches,
            );

            // 首次显式赋值完成后，向当前词法块授予读取权限
            if (node.operator === "=") {
              blockScopes[blockScopes.length - 1].add(name);
            }

            recordWrite(name, ctx);
            patches.push({
              start: node.start,
              end: node.end,
              replacement: options.emitAssign(name, node.operator, rhsCode, ctx),
            });
            this.skip();
            return;
          }

          if (
            node.left?.type === "Identifier" &&
            isReactive(node.left.name, currentScope, extraShadows)
          ) {
            if (options.mutableLocals?.has(node.left.name)) {
              if (options.forbidMutableLocalsContext) {
                throw new Error(
                  `[Levia] ${options.forbidMutableLocalsContext} cannot capture or mutate outer mutable local "${node.left.name}". Store mutable state inside the resource handle returned by create() instead.`,
                );
              }
            } else {
              throw new Error(
                `[Levia Compiler] Cannot assign directly to reactive variable "${node.left.name}". Use "${node.left.name}.next = ..." instead.`,
              );
            }
          }

          if (
            node.left?.type === "ObjectPattern" ||
            node.left?.type === "ArrayPattern"
          ) {
            const targets: any[] = [];
            collectPatternIdentifiers(node.left, targets);
            for (const id of targets) {
              if (isReactive(id.name, currentScope, extraShadows)) {
                throw new Error(
                  `[Levia Compiler] Cannot assign to reactive variable "${id.name}" via destructuring. Use "${id.name}.next = ..." instead.`,
                );
              }
            }
          }
        }

        // 6. 自增/自减表达式：禁止 x.next++ / ++x.next 与直接 x++
        if (node.type === "UpdateExpression") {
          if (
            isReactiveMember(node.argument, "next", currentScope, extraShadows)
          ) {
            const name: string = node.argument.object.name;
            throw new Error(
              `[Levia Compiler] Update expression on "${name}.next" is forbidden. Use "${name}.next = ${name} + 1;" instead.`,
            );
          }

          if (
            isReactiveMember(node.argument, "$", currentScope, extraShadows)
          ) {
            const name: string = node.argument.object.name;
            throw new Error(
              `[Levia Compiler] Legacy "${name}.$" syntax is removed. Use "${name}.next = ..." instead.`,
            );
          }

          if (
            node.argument?.type === "Identifier" &&
            isReactive(node.argument.name, currentScope, extraShadows)
          ) {
            if (options.mutableLocals?.has(node.argument.name)) {
              if (options.forbidMutableLocalsContext) {
                throw new Error(
                  `[Levia] ${options.forbidMutableLocalsContext} cannot capture or mutate outer mutable local "${node.argument.name}". Store mutable state inside the resource handle returned by create() instead.`,
                );
              }
            } else {
              throw new Error(
                `[Levia Compiler] Cannot update reactive variable "${node.argument.name}" directly. Use "${node.argument.name}.next = ..." instead.`,
              );
            }
          }
        }

        // 7. 拦截 for (x of list) / for (x in obj) 直接给外层响应式变量赋值
        if (
          (node.type === "ForOfStatement" || node.type === "ForInStatement") &&
          node.left?.type !== "VariableDeclaration"
        ) {
          const targets: any[] = [];
          collectPatternIdentifiers(node.left, targets);
          for (const id of targets) {
            if (isReactive(id.name, currentScope, extraShadows)) {
              throw new Error(
                `[Levia Compiler] Cannot use reactive variable "${id.name}" as a loop assignment target. Declare a local loop variable instead.`,
              );
            }
          }
        }

        // 8. 对象字面量简写 { x } -> { x: col_x[row] }
        if (
          node.type === "Property" &&
          parent?.type === "ObjectExpression" &&
          node.shorthand &&
          !node.computed &&
          node.value?.type === "Identifier"
        ) {
          const name: string = node.value.name;
          if (isReactive(name, currentScope, extraShadows)) {
            reads.add(name);
            patches.push({
              start: node.start,
              end: node.end,
              replacement: `${name}: ${options.emitRead(name, fnDepth > 0)}`,
            });
            this.skip();
            return;
          }
        }

        // 9. 拦截废弃的 x.$ 读取
        if (isReactiveMember(node, "$", currentScope, extraShadows)) {
          const name: string = node.object.name;
          throw new Error(
            `[Levia Compiler] Legacy "${name}.$" syntax is removed. Read "${name}" directly or write "${name}.next = ...".`,
          );
        }

        // 10. 纯读取位置的 x.next（必须已在当前词法块声明权限）
        if (isReactiveMember(node, "next", currentScope, extraShadows)) {
          const name: string = node.object.name;
          assertCanAccessNext(name, fnDepth);
          if (!hasNextReadPermission(name, blockScopes, fnBarrierStack)) {
            throw new Error(
              `[Levia Compiler] Cannot read "${name}.next" before assigning to it in the current lexical block.`,
            );
          }
          const emitReadNext =
            options.emitReadNext ??
            ((n: string, nested: boolean) => options.emitRead(n, nested));
          patches.push({
            start: node.start,
            end: node.end,
            replacement: emitReadNext(name, fnDepth > 0),
          });
          this.skip();
          return;
        }

        // 11. 自定义字段访问改写（如 props.foo / item.x）
        if (
          options.emitField &&
          node.type === "MemberExpression" &&
          !node.computed &&
          node.object.type === "Identifier" &&
          node.property.type === "Identifier" &&
          isReactive(node.object.name, currentScope, extraShadows)
        ) {
          const replacement = options.emitField(
            node.object.name,
            node.property.name,
            fnDepth > 0,
          );
          if (replacement) {
            patches.push({ start: node.start, end: node.end, replacement });
            this.skip();
            return;
          }
        }

        // 12. 普通标识符值引用
        if (
          node.type === "Identifier" &&
          !(parent?.type === "VariableDeclarator" && parent.id === node) &&
          isReference(node, parent) &&
          isReactive(node.name, currentScope, extraShadows)
        ) {
          if (
            options.forbidMutableLocalsContext &&
            options.mutableLocals?.has(node.name)
          ) {
            throw new Error(
              `[Levia] ${options.forbidMutableLocalsContext} cannot capture or mutate outer mutable local "${node.name}". Store mutable state inside the resource handle returned by create() instead.`,
            );
          }
          reads.add(node.name);
          patches.push({
            start: node.start,
            end: node.end,
            replacement: options.emitRead(node.name, fnDepth > 0),
          });
          this.skip();
          return;
        }

        // === 以下为非 skip 节点：维护作用域、块级权限与闭包深度栈 ===
        if (scopeMap.has(node)) {
          scopeStack.push(currentScope);
          currentScope = scopeMap.get(node)!;
        }

        let extraAdded = 0;
        if (node.type === "ClassExpression" && node.id?.type === "Identifier") {
          extraShadows.push(new Set([node.id.name]));
          extraAdded = 1;
        }
        pushedExtraCount.push(extraAdded);

        const isNestedFn = node !== ast && FUNCTION_NODES.has(node.type);
        if (isNestedFn) {
          fnDepth++;
          blockScopes.push(new Set());
          fnBarrierStack.push(blockScopes.length - 1);
          pushedBlockFlags.push(true);
          pushedBarrierFlags.push(true);
        } else if (
          node.type === "BlockStatement" ||
          isIsolatedBranchBody(node, parent)
        ) {
          blockScopes.push(new Set());
          pushedBlockFlags.push(true);
          pushedBarrierFlags.push(false);
        } else {
          pushedBlockFlags.push(false);
          pushedBarrierFlags.push(false);
        }
      },

      leave(node: any) {
        if (!node || typeof node.type !== "string") return;

        if (pushedBarrierFlags.pop()) {
          fnBarrierStack.pop();
          fnDepth--;
        }
        if (pushedBlockFlags.pop()) {
          blockScopes.pop();
        }

        const extraAdded = pushedExtraCount.pop() ?? 0;
        for (let i = 0; i < extraAdded; i++) {
          extraShadows.pop();
        }

        if (scopeMap.has(node)) {
          currentScope = scopeStack.pop()!;
        }
      },
    });
  }

  const rootPatches: Patch[] = [];
  const rootBlocks: Set<string>[] = [new Set()];
  const rootBarriers: number[] = [0];
  walkSubtree(
    ast,
    analyzed.scope,
    0,
    [],
    rootBlocks,
    rootBarriers,
    rootPatches,
  );

  return {
    code: applyPatches(source, ast.start, ast.end, rootPatches),
    reads,
    writes,
  };
}
