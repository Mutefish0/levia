import type { HostTemplateNode } from "levia-js";

/**
 * Context passed to CompilerBackend hooks during code emission.
 * Allows any renderer backend (DOM, WebGPU, Canvas, Terminal, etc.) to register
 * its own tree-shakeable runtime helper imports and module-level init statements.
 */
export interface BackendEmitContext {
  /** Register named imports from any module specifier (e.g. "levia-js", "@levia/dom", "@levia/webgpu"). */
  addImport(specifier: string, ...names: string[]): void;
  /** Register a module-level initialization statement (deduplicated by exact string). */
  addModuleInit(statement: string): void;
}

export interface HostTemplateBlueprint {
  /** Unique module-level variable name for the compiled template factory. */
  readonly varName: string;
  /** Unique module-level variable name for an optional reusable slots array. */
  readonly slotsVar: string;
  /** Number of addressable slots inside `blueprint`. */
  readonly slotCount: number;
  /** Runtime prop names bound to each slot index (0..slotCount - 1). */
  readonly slotPropNames?: ReadonlyArray<readonly string[]>;
  /** Renderer-agnostic static host subtree descriptor. */
  readonly blueprint: HostTemplateNode;
  /** True when this template is a static root-table host mounted directly into the root container. */
  readonly isRoot?: boolean;
}

export interface HostCreateRequest {
  /** Local variable name to declare and bind the created host to (e.g. "__h"). */
  readonly targetVar: string;
  /** Intrinsic tag name (e.g. "div", "mesh", "#text"), or undefined for generic `<host>`. */
  readonly tag?: string;
  /** Parent host expression if nested inside another host. */
  readonly parentExpr?: string;
  /** Sibling anchor expression (insert before this host), if any. */
  readonly beforeExpr?: string;
  /** Current line indentation. */
  readonly indent: string;
  /** Active commit batch variable name, if inside a `planCommitBatch` scope. */
  readonly batchVar?: string;
}

export interface HostSetPropRequest {
  /** Target host expression (e.g. "__h", "cols.host0[__r]", "__n2"). */
  readonly hostExpr: string;
  /** Statically known intrinsic tag name of the target host, if any. */
  readonly tag?: string;
  /** Property or event name (e.g. "className", "textContent", "onClick", "x"). */
  readonly propName: string;
  /** JS expression evaluating to the property value. */
  readonly valueExpr: string;
  /** True when the binding is an event handler (e.g. `onClick`). */
  readonly isEvent?: boolean;
  /** "mount" during initial host creation, "update" during subsequent reactive commits. */
  readonly phase: "mount" | "update";
}

export interface CommitBatchContext {
  /** Unique scope identifier for generated local variables. */
  readonly scopeId: string;
  /** True when this commit loop iterates over a `<List>` table. */
  readonly isLoop: boolean;
  /** True when hosts in this commit loop may be deleted or re-ordered out of append order. */
  readonly hasDynamicOrder: boolean;
}

export interface CommitBatchPlan {
  /** Local batch handle variable name passed into `emitInsertHost` / `emitCreateHost`. */
  readonly batchVar: string;
  /** Statements emitted immediately before the commit loop. */
  readonly beforeLoop: string[];
  /** Statements emitted immediately after the commit loop (e.g. flushing a fragment or GPU buffer). */
  readonly afterLoop: string[];
  /**
   * Optional barrier statement emitted before any operation that requires pending batched
   * inserts to be flushed first (e.g. `removeHost` / `clearChildren`).
   */
  readonly flushStmt?: string;
}

/**
 * Pluggable renderer codegen backend for `@levia/compiler`.
 *
 * The compiler owns the frontend & middle-end (TSX -> SoA Tables, DAG, L1/L2 dirty tracking,
 * lifecycle & resource management) and delegates ONLY host-level lowering to this interface.
 */
export interface CompilerBackend {
  /** Human-readable backend identifier (e.g. "generic", "dom", "webgpu"). */
  readonly name: string;

  /**
   * When true, the compiler groups maximal static host subtrees into `HostTemplateBlueprint`s
   * and invokes `emitTemplateDecl`, `emitInstantiateTemplate`, and `emitInsertHost`.
   */
  readonly supportsTemplates?: boolean;

  /**
   * Optional predicate deciding whether a static literal prop on `tag` may be baked into
   * the template blueprint instead of set imperatively at mount time.
   */
  canBakeTemplateProp?(tag: string, propName: string): boolean;

  /** Emit module-level template declaration(s) for a blueprint. */
  emitTemplateDecl?(ctx: BackendEmitContext, tmpl: HostTemplateBlueprint): string[];

  /**
   * Emit statement(s) to instantiate a template into `targetVar`, returning an array of
   * JS expressions indexed by slot number (`0..tmpl.slotCount - 1`).
   */
  emitInstantiateTemplate?(
    ctx: BackendEmitContext,
    tmpl: HostTemplateBlueprint,
    targetVar: string,
    indent: string,
  ): { lines: string[]; slotExprs: string[] };

  /** Emit statement(s) to attach an instantiated template root to its parent/anchor (or batch). */
  emitInsertHost?(
    ctx: BackendEmitContext,
    hostExpr: string,
    parentExpr: string | undefined,
    beforeExpr: string | undefined,
    indent: string,
    batchVar?: string,
  ): string[];

  /** Emit statement(s) to create a single non-template host node and bind it to `req.targetVar`. */
  emitCreateHost(ctx: BackendEmitContext, req: HostCreateRequest): string[];

  /** Emit a single statement (no leading indent) to set a prop/event on a host node. */
  emitSetProp(ctx: BackendEmitContext, req: HostSetPropRequest): string;

  /** Emit a single statement (no leading indent) to remove/destroy a host node. */
  emitRemoveHost(ctx: BackendEmitContext, hostExpr: string): string;

  /** Emit a single statement (no leading indent) to swap two live host nodes in place. */
  emitSwapHosts?(ctx: BackendEmitContext, hostAExpr: string, hostBExpr: string): string;

  /** Emit a single statement (no leading indent) to clear all children of a container host. */
  emitClearChildren?(ctx: BackendEmitContext, parentExpr: string): string;

  /** Optional hook to wrap a commit loop with a renderer-specific batching context. */
  planCommitBatch?(ctx: BackendEmitContext, info: CommitBatchContext): CommitBatchPlan | null;

  /**
   * Optional lifecycle hook called by build plugins (e.g. Vite) at the start of a build
   * so a backend can reset and configure build-time asset extraction.
   */
  onBuildStart?(context?: { mode?: "serve" | "build" }): void;

  /**
   * Optional hook called by build plugins to transform an entry host document
   * (e.g. `index.html`) using assets collected during compilation.
   */
  transformDocument?(doc: string): string;
}

const DEFAULT_NON_STATIC_TEMPLATE_PROPS = new Set([
  "style",
  "value",
  "checked",
  "disabled",
  "kind",
  "transform",
  "opacity",
  "translate",
  "scale",
  "rotate",
  "willChange",
]);

/**
 * Default renderer-agnostic backend targeting `levia`'s `HostAdapter` protocol.
 */
export function createGenericBackend(options?: { templates?: boolean }): CompilerBackend {
  const supportsTemplates = options?.templates ?? false;

  return {
    name: "generic",
    supportsTemplates,

    canBakeTemplateProp(_tag: string, propName: string): boolean {
      return !DEFAULT_NON_STATIC_TEMPLATE_PROPS.has(propName);
    },

    emitTemplateDecl(ctx, tmpl): string[] {
      ctx.addImport("levia-js", "createTemplate");
      const out = [
        `const ${tmpl.varName} = createTemplate(${JSON.stringify(tmpl.blueprint)});`,
      ];
      if (tmpl.slotCount > 0) {
        out.push(`const ${tmpl.slotsVar} = new Array(${tmpl.slotCount});`);
      }
      return out;
    },

    emitInstantiateTemplate(_ctx, tmpl, targetVar, indent) {
      const call =
        tmpl.slotCount > 0
          ? `${indent}const ${targetVar} = ${tmpl.varName}(${tmpl.slotsVar});`
          : `${indent}const ${targetVar} = ${tmpl.varName}();`;
      const slotExprs: string[] = [];
      for (let i = 0; i < tmpl.slotCount; i++) {
        slotExprs.push(`${tmpl.slotsVar}[${i}]`);
      }
      return { lines: [call], slotExprs };
    },

    emitInsertHost(ctx, hostExpr, parentExpr, beforeExpr, indent): string[] {
      ctx.addImport("levia-js", "insertHost");
      if (beforeExpr !== undefined) {
        return [`${indent}insertHost(${hostExpr}, ${parentExpr ?? "undefined"}, ${beforeExpr});`];
      }
      if (parentExpr !== undefined) {
        return [`${indent}insertHost(${hostExpr}, ${parentExpr});`];
      }
      return [`${indent}insertHost(${hostExpr});`];
    },

    emitCreateHost(ctx, req): string[] {
      ctx.addImport("levia-js", "createHost");
      const tagArg = req.tag ? JSON.stringify(req.tag) : "undefined";
      const infoParts: string[] = [];
      if (req.parentExpr !== undefined) infoParts.push(`parent: ${req.parentExpr}`);
      if (req.beforeExpr !== undefined) infoParts.push(`before: ${req.beforeExpr}`);
      if (infoParts.length > 0) {
        return [`${req.indent}const ${req.targetVar} = createHost(${tagArg}, { ${infoParts.join(", ")} });`];
      }
      if (req.tag) {
        return [`${req.indent}const ${req.targetVar} = createHost(${tagArg});`];
      }
      return [`${req.indent}const ${req.targetVar} = createHost();`];
    },

    emitSetProp(ctx, req): string {
      ctx.addImport("levia-js", "setHostProp");
      return `setHostProp(${req.hostExpr}, ${JSON.stringify(req.propName)}, ${req.valueExpr});`;
    },

    emitRemoveHost(ctx, hostExpr): string {
      ctx.addImport("levia-js", "removeHost");
      return `removeHost(${hostExpr});`;
    },

    emitSwapHosts(ctx, hostAExpr, hostBExpr): string {
      ctx.addImport("levia-js", "swapHosts");
      return `swapHosts(${hostAExpr}, ${hostBExpr});`;
    },

    emitClearChildren(ctx, parentExpr): string {
      ctx.addImport("levia-js", "clearChildren");
      return `clearChildren(${parentExpr});`;
    },
  };
}
