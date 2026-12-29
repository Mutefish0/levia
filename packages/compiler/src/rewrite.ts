import { analyze, type Scope } from "periscopic";
import isReference from "is-reference";
import { walk } from "estree-walker";

export type WriteContext = "pipeline" | "external";
export type NextPolicy = "callback" | "init" | "readonly";

export interface ReactiveRewriteOptions {
  /** 外层作用域中所有响应式变量名（useState / useMemo / Reactive<T> props） */
  reactiveVars: ReadonlySet<string>;
  /** 外层作用域中的状态写入函数映射：setterName -> setterKey */
  setterVars?: ReadonlyMap<string, string>;
  /** 可选成员形式的状态写入函数解析（如 props.onUpdate / ctx.setTotal） */
  resolveMemberSetter?: (objName: string, propName: string) => string | undefined;
  /** 只读响应式变量名（如 useMemo、原子 prop），禁止直接写入 */
  readonlyVars?: ReadonlySet<string>;
  /**
   * reactiveVars / setterVars 所属的 periscopic Scope：
   * - 传入 null / "external"（默认）：分析独立子树，声明在子树外部
   * - 传入 "root" 或组件根 Scope：分析完整组件体
   */
  reactiveOwnerScope?: "external" | "root" | Scope | null;
  /** 根节点处的初始写入上下文（useEffect 顶层为 "pipeline"，事件/外部回调为 "external"） */
  initialWriteContext?: WriteContext;
  /**
   * 状态写入策略：
   * - "callback"（默认）：顶层及嵌套回调均允许调用 setter
   * - "init"：顶层禁止调用 setter，但允许在嵌套回调（登记的事件/定时器）中使用
   * - "readonly"：任意深度均禁止调用 setter（Memo / 模板求值 / useResource dispose）
   */
  nextPolicy?: NextPolicy;
  /** 禁止时的语义说明，用于错误提示 */
  nextPolicyContext?: string;
  /** 若设置，禁止在改写范围内捕获或修改外层可变 let 局部变量 */
  forbidMutableLocalsContext?: string;
  propsName?: string;
  mutableLocals?: ReadonlySet<string>;
  /** 1-level record reactive variable names (forbids direct field mutation like pos.x = 1) */
  recordVars?: ReadonlySet<string>;
  /** Reactive record prop keys on propsName (forbids props.pos.x = 1 while allowing plain mutable prop objects like props.log.count++) */
  recordPropKeys?: ReadonlySet<string>;
  emitField?: (name: string, key: string, nested: boolean) => string | undefined;
  /** Optional 2-level member access rewrite (e.g. props.pos.x or ctx.pos.x) */
  emitNestedField?: (
    objName: string,
    midProp: string,
    leafProp: string,
    nested: boolean,
  ) => string | undefined;
  /** 读取已提交的当前值 x */
  emitRead: (name: string, nested: boolean) => string;
  /** 生成 setX(value) 写入代码 */
  emitAssign: (
    name: string,
    operator: string,
    rhsCode: string,
    context: WriteContext,
  ) => string;
  /** 生成 setX((staged) => ...) 增量更新代码 */
  emitUpdateFn?: (
    name: string,
    fnCode: string,
    context: WriteContext,
  ) => string;
  /** Optional specialized rewrite for record setter calls (zero-alloc literal / functional spread lowering) */
  emitRecordSetterCall?: (
    setterKey: string,
    setterLabel: string,
    argNode: any,
    context: WriteContext,
    helpers: {
      rewriteExpr: (
        node: any,
        extraOverrides?: {
          shadowParam?: string;
          resolveParamField?: (fieldName: string) => string | undefined;
        },
      ) => { code: string; paramEscaped: boolean };
    },
  ) => string | undefined;
  /** 将逃逸为值的 setX 改写为按需缓存的列读取（不提供时禁止作为值传递） */
  emitSetterValue?: (name: string, nested: boolean) => string;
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

function unwrapParens(node: any): any {
  let cur = node;
  while (cur && cur.type === "ParenthesizedExpression") {
    cur = cur.expression;
  }
  return cur;
}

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

  function isOuterName(
    name: string,
    scope: Scope,
    extraShadows: ReadonlyArray<ReadonlySet<string>>,
  ): boolean {
    for (let i = extraShadows.length - 1; i >= 0; i--) {
      if (extraShadows[i].has(name)) return false;
    }
    return scope.find_owner(name) === reactiveOwnerScope;
  }

  function isReactive(
    name: string,
    scope: Scope,
    extraShadows: ReadonlyArray<ReadonlySet<string>>,
  ): boolean {
    return options.reactiveVars.has(name) && isOuterName(name, scope, extraShadows);
  }

  function isSetter(
    name: string,
    scope: Scope,
    extraShadows: ReadonlyArray<ReadonlySet<string>>,
  ): boolean {
    return (
      Boolean(options.setterVars?.has(name)) &&
      isOuterName(name, scope, extraShadows)
    );
  }

  function assertCanWrite(setterName: string, fnDepth: number): void {
    if (nextPolicy === "readonly") {
      throw new Error(
        `[Levia Compiler] Cannot call "${setterName}()" in ${nextPolicyLabel}.`,
      );
    }
    if (nextPolicy === "init" && fnDepth === 0) {
      throw new Error(
        `[Levia Compiler] Cannot call "${setterName}()" in component initialization. Move state writes into an event, async, or effect callback.`,
      );
    }
  }

  function throwSetterAsValue(setterName: string): never {
    throw new Error(
      `[Levia Compiler] State setter "${setterName}" can only be called directly (e.g. ${setterName}(value) or ${setterName}((staged) => ...)), not passed or stored as a value.`,
    );
  }

  function walkSubtree(
    subRoot: any,
    startScope: Scope,
    startFnDepth: number,
    startExtraShadows: ReadonlyArray<ReadonlySet<string>>,
    patches: Patch[],
    paramOverride?: {
      name: string;
      resolveField: (fieldName: string) => string | undefined;
      onEscape: () => void;
    },
  ): void {
    let currentScope = startScope;
    let fnDepth = startFnDepth;
    const scopeStack: Scope[] = [];
    const extraShadows: ReadonlySet<string>[] = [...startExtraShadows];
    const pushedExtraCount: number[] = [];
    const pushedFnFlags: boolean[] = [];

    function isParamOverride(name: string): boolean {
      if (!paramOverride || name !== paramOverride.name) return false;
      // Not shadowed by an inner scope inside subRoot
      for (let i = extraShadows.length - 1; i >= 0; i--) {
        if (extraShadows[i].has(name)) return false;
      }
      const owner = currentScope.find_owner(name);
      return owner === startScope || owner === reactiveOwnerScope;
    }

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
            patches,
          );
          const switchNames = collectSwitchLexicalNames(node);
          const nextExtra =
            switchNames.size > 0
              ? [...extraShadows, switchNames]
              : extraShadows;
          const switchScope = scopeMap.get(node) ?? currentScope;
          for (const c of node.cases ?? []) {
            walkSubtree(c, switchScope, fnDepth, nextExtra, patches);
          }
          this.skip();
          return;
        }

        // 3. 拦截 props 写入（props.x = ...）与 record 状态字段写入（pos.x = ... / pos.x++）
        if (
          node.type === "AssignmentExpression" ||
          node.type === "UpdateExpression"
        ) {
          const target = node.left ?? node.argument;
          const owner = target?.object;
          if (
            options.propsName &&
            owner?.type === "Identifier" &&
            owner.name === options.propsName &&
            !currentScope.find_owner(owner.name)
          ) {
            throw new Error("[Levia] Component props are read-only.");
          }
          if (
            options.recordVars &&
            target?.type === "MemberExpression" &&
            owner?.type === "Identifier" &&
            options.recordVars.has(owner.name) &&
            isOuterName(owner.name, currentScope, extraShadows)
          ) {
            const propLabel =
              !target.computed && target.property?.type === "Identifier"
                ? `${owner.name}.${target.property.name}`
                : owner.name;
            throw new Error(
              `[Levia Compiler] Cannot assign directly to reactive record field "${propLabel}". Use its setter function from useState() instead.`,
            );
          }
          if (
            options.propsName &&
            options.recordPropKeys &&
            target?.type === "MemberExpression" &&
            owner?.type === "MemberExpression" &&
            !owner.computed &&
            owner.object?.type === "Identifier" &&
            owner.object.name === options.propsName &&
            owner.property?.type === "Identifier" &&
            options.recordPropKeys.has(owner.property.name) &&
            !currentScope.find_owner(owner.object.name)
          ) {
            throw new Error(
              `[Levia Compiler] Cannot assign directly to reactive record prop "${owner.object.name}.${owner.property.name}".`,
            );
          }
        }

        // 4. 直接调用状态 setter：setX(value) / setX((staged) => ...) 或 props.onSet(...) / ctx.setX(...)
        if (node.type === "CallExpression") {
          let setterLabel: string | null = null;
          let setterKey: string | null = null;

          if (
            node.callee?.type === "Identifier" &&
            isSetter(node.callee.name, currentScope, extraShadows)
          ) {
            const name: string = node.callee.name;
            setterLabel = name;
            setterKey = options.setterVars!.get(name)!;
          } else if (
            options.resolveMemberSetter &&
            node.callee?.type === "MemberExpression" &&
            !node.callee.computed &&
            node.callee.object?.type === "Identifier" &&
            node.callee.property?.type === "Identifier" &&
            isOuterName(node.callee.object.name, currentScope, extraShadows)
          ) {
            const resolved = options.resolveMemberSetter(
              node.callee.object.name,
              node.callee.property.name,
            );
            if (resolved) {
              setterLabel = `${node.callee.object.name}.${node.callee.property.name}`;
              setterKey = resolved;
            }
          }

          if (setterLabel && setterKey) {
            assertCanWrite(setterLabel, fnDepth);

            const args: any[] = node.arguments ?? [];
            if (args.length !== 1) {
              throw new Error(
                `[Levia Compiler] "${setterLabel}()" requires exactly 1 argument.`,
              );
            }
            const arg = args[0];
            if (arg.type === "SpreadElement") {
              throw new Error(
                `[Levia Compiler] "${setterLabel}()" does not support spread arguments.`,
              );
            }

            const ctx: WriteContext =
              fnDepth > 0 ? "external" : initialWriteContext;
            const unwrappedArg = unwrapParens(arg);

            if (options.emitRecordSetterCall) {
              const recordReplacement = options.emitRecordSetterCall(
                setterKey,
                setterLabel,
                unwrappedArg,
                ctx,
                {
                  rewriteExpr(subNode, extraOverrides) {
                    const subPatches: Patch[] = [];
                    let paramEscaped = false;
                    const subScope = scopeMap.get(subNode) ?? currentScope;
                    const nextExtra = extraOverrides?.shadowParam
                      ? [...extraShadows, new Set([extraOverrides.shadowParam])]
                      : extraShadows;
                    walkSubtree(
                      subNode,
                      subScope,
                      fnDepth,
                      extraOverrides?.resolveParamField ? extraShadows : nextExtra,
                      subPatches,
                      extraOverrides?.shadowParam &&
                        extraOverrides?.resolveParamField
                        ? {
                            name: extraOverrides.shadowParam,
                            resolveField: extraOverrides.resolveParamField,
                            onEscape: () => {
                              paramEscaped = true;
                            },
                          }
                        : undefined,
                    );
                    return {
                      code: applyPatches(
                        source,
                        subNode.start,
                        subNode.end,
                        subPatches,
                      ),
                      paramEscaped,
                    };
                  },
                },
              );
              if (recordReplacement !== undefined) {
                recordWrite(setterKey, ctx);
                patches.push({
                  start: node.start,
                  end: node.end,
                  replacement: recordReplacement,
                });
                this.skip();
                return;
              }
            }

            const argPatches: Patch[] = [];
            walkSubtree(arg, currentScope, fnDepth, extraShadows, argPatches);
            const argCode = applyPatches(source, arg.start, arg.end, argPatches);

            recordWrite(setterKey, ctx);
            const isUpdaterFn =
              unwrappedArg?.type === "ArrowFunctionExpression" ||
              unwrappedArg?.type === "FunctionExpression";

            if (isUpdaterFn) {
              if (!options.emitUpdateFn) {
                throw new Error(
                  `[Levia Compiler] Functional updater "${setterLabel}((staged) => ...)" is not supported in this context.`,
                );
              }
              patches.push({
                start: node.start,
                end: node.end,
                replacement: options.emitUpdateFn(setterKey, argCode, ctx),
              });
            } else {
              patches.push({
                start: node.start,
                end: node.end,
                replacement: options.emitAssign(setterKey, "=", argCode, ctx),
              });
            }
            this.skip();
            return;
          }
        }

        // 5. 拦截非法直接赋值（包括响应式变量与 setter）
        if (node.type === "AssignmentExpression") {
          if (node.left?.type === "Identifier") {
            if (isSetter(node.left.name, currentScope, extraShadows)) {
              throwSetterAsValue(node.left.name);
            }
            if (isReactive(node.left.name, currentScope, extraShadows)) {
              if (options.mutableLocals?.has(node.left.name)) {
                if (options.forbidMutableLocalsContext) {
                  throw new Error(
                    `[Levia] ${options.forbidMutableLocalsContext} cannot capture or mutate outer mutable local "${node.left.name}". Store mutable state inside the resource handle returned by create() instead.`,
                  );
                }
              } else {
                throw new Error(
                  `[Levia Compiler] Cannot assign directly to reactive variable "${node.left.name}". Use its setter function from useState() instead.`,
                );
              }
            }
          }

          if (
            node.left?.type === "ObjectPattern" ||
            node.left?.type === "ArrayPattern"
          ) {
            const targets: any[] = [];
            collectPatternIdentifiers(node.left, targets);
            for (const id of targets) {
              if (isSetter(id.name, currentScope, extraShadows)) {
                throwSetterAsValue(id.name);
              }
              if (isReactive(id.name, currentScope, extraShadows)) {
                throw new Error(
                  `[Levia Compiler] Cannot assign to reactive variable "${id.name}" via destructuring. Use its setter function from useState() instead.`,
                );
              }
            }
          }
        }

        // 6. 自增/自减表达式：禁止对响应式变量或 setter 使用 ++ / --
        if (node.type === "UpdateExpression") {
          if (node.argument?.type === "Identifier") {
            if (isSetter(node.argument.name, currentScope, extraShadows)) {
              throwSetterAsValue(node.argument.name);
            }
            if (isReactive(node.argument.name, currentScope, extraShadows)) {
              if (options.mutableLocals?.has(node.argument.name)) {
                if (options.forbidMutableLocalsContext) {
                  throw new Error(
                    `[Levia] ${options.forbidMutableLocalsContext} cannot capture or mutate outer mutable local "${node.argument.name}". Store mutable state inside the resource handle returned by create() instead.`,
                  );
                }
              } else {
                throw new Error(
                  `[Levia Compiler] Cannot update reactive variable "${node.argument.name}" directly. Use its setter function from useState() instead.`,
                );
              }
            }
          }
        }

        // 7. 拦截 for (x of list) / for (x in obj) 直接给外层响应式变量或 setter 赋值
        if (
          (node.type === "ForOfStatement" || node.type === "ForInStatement") &&
          node.left?.type !== "VariableDeclaration"
        ) {
          const targets: any[] = [];
          collectPatternIdentifiers(node.left, targets);
          for (const id of targets) {
            if (isSetter(id.name, currentScope, extraShadows)) {
              throwSetterAsValue(id.name);
            }
            if (isReactive(id.name, currentScope, extraShadows)) {
              throw new Error(
                `[Levia Compiler] Cannot use reactive variable "${id.name}" as a loop assignment target. Declare a local loop variable instead.`,
              );
            }
          }
        }

        // 8. 对象字面量简写 { x } -> { x: col_x[row] }；{ setX } -> { setX: cachedSetter }
        if (
          node.type === "Property" &&
          parent?.type === "ObjectExpression" &&
          node.shorthand &&
          !node.computed &&
          node.value?.type === "Identifier"
        ) {
          const name: string = node.value.name;
          if (isSetter(name, currentScope, extraShadows)) {
            if (!options.emitSetterValue) {
              throwSetterAsValue(name);
            }
            const setterKey = options.setterVars!.get(name)!;
            patches.push({
              start: node.start,
              end: node.end,
              replacement: `${name}: ${options.emitSetterValue(setterKey, fnDepth > 0)}`,
            });
            this.skip();
            return;
          }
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

        // 8.5 参数成员替换（用于 record setter 的 (prev) => ({ ...prev, x: prev.x + 1 })）
        if (
          paramOverride &&
          node.type === "MemberExpression" &&
          !node.computed &&
          node.object?.type === "Identifier" &&
          node.property?.type === "Identifier" &&
          isParamOverride(node.object.name)
        ) {
          const rep = paramOverride.resolveField(node.property.name);
          if (rep !== undefined) {
            patches.push({ start: node.start, end: node.end, replacement: rep });
            this.skip();
            return;
          }
        }

        // 9a. 2 层成员访问改写（如 props.pos.x / ctx.pos.x）
        if (
          options.emitNestedField &&
          node.type === "MemberExpression" &&
          !node.computed &&
          node.property?.type === "Identifier" &&
          node.object?.type === "MemberExpression" &&
          !node.object.computed &&
          node.object.object?.type === "Identifier" &&
          node.object.property?.type === "Identifier" &&
          isReactive(node.object.object.name, currentScope, extraShadows)
        ) {
          const replacement = options.emitNestedField(
            node.object.object.name,
            node.object.property.name,
            node.property.name,
            fnDepth > 0,
          );
          if (replacement) {
            patches.push({ start: node.start, end: node.end, replacement });
            this.skip();
            return;
          }
        }

        // 9. 自定义字段访问改写（如 props.foo / item.x / pos.x）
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

        // 10. 普通标识符引用：逃逸 setter 改写为缓存列引用，改写响应式变量读取
        if (
          node.type === "Identifier" &&
          !(parent?.type === "VariableDeclarator" && parent.id === node) &&
          isReference(node, parent)
        ) {
          if (paramOverride && isParamOverride(node.name)) {
            paramOverride.onEscape();
            this.skip();
            return;
          }
          if (isSetter(node.name, currentScope, extraShadows)) {
            if (!options.emitSetterValue) {
              throwSetterAsValue(node.name);
            }
            const setterKey = options.setterVars!.get(node.name)!;
            patches.push({
              start: node.start,
              end: node.end,
              replacement: options.emitSetterValue(setterKey, fnDepth > 0),
            });
            this.skip();
            return;
          }
          if (isReactive(node.name, currentScope, extraShadows)) {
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
        }

        // === 以下为非 skip 节点：维护作用域与闭包深度栈 ===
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
          pushedFnFlags.push(true);
        } else {
          pushedFnFlags.push(false);
        }
      },

      leave(node: any) {
        if (!node || typeof node.type !== "string") return;

        if (pushedFnFlags.pop()) {
          fnDepth--;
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
  walkSubtree(ast, analyzed.scope, 0, [], rootPatches);

  return {
    code: applyPatches(source, ast.start, ast.end, rootPatches),
    reads,
    writes,
  };
}
