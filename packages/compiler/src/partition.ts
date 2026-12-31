import type { AtomicType } from "levia-js";
import { analyze, type Scope } from "periscopic";
import isReference from "is-reference";
import { walk } from "estree-walker";
import { parseSnippetWithOxc } from "./ast.js";
import { b, printExpr } from "./ast-builder.js";
import type {
  ChildComponentIR,
  ChildPropIR,
  ComponentIR,
  ForLoopIR,
  HostGuardIR,
  InitStepIR,
  ListDeclIR,
  TemplateOrderItemIR,
} from "./ir.js";

export interface FiberNode {
  id: number;
  kind: "component" | "for" | "ref";
  /** Component name (for kind === "component" or the target of a "ref") */
  componentName?: string;
  /** ComponentIR definition (for kind === "component") */
  comp?: ComponentIR;
  /** Invocation in parent (undefined for root) */
  childIR?: ChildComponentIR;
  /** Index inside parent ComponentIR.children */
  childIndexInParent?: number;
  /** For kind === "for": the ForLoopIR */
  loopIR?: ForLoopIR;
  /** Index inside parent ComponentIR.loops */
  loopIndexInParent?: number;
  /** Position inside parent's templateOrder */
  templateOrderIdx?: number;
  /** Direct children fibers (empty for "ref") */
  children: FiberNode[];
  /** Number of reactive columns owned directly by this fiber (useState + useMemo; 0 for ref/for) */
  selfCol: number;
  /** Bottom-up total columns in this subtree (selfCol + sum(child.sumCol); 0 for ref) */
  sumCol: number;
  /** For kind === "ref": ID of the extracted PartitionTree this ref points to */
  refTreeId?: number;
  /** For kind === "ref": parent FiberNode that owns this ref */
  parent?: FiberNode;
}

export interface PartitionTree {
  id: number;
  root: FiberNode;
  /** True if extracted from a <List>/<For> in Step 2 */
  isFor: boolean;
  /** Number of ref fibers pointing to this tree (1 for single extract, N for shared group) */
  refCount: number;
}

export type PartitionAction =
  | { kind: "extract"; parent: FiberNode; child: FiberNode }
  | { kind: "share"; parent: FiberNode; children: FiberNode[] };

export interface PartitionPlan {
  /** Extractions to apply to this tree. Empty = keep whole tree in 1 table. */
  extractions: PartitionAction[];
}

export type PartitionHeuristic = (tree: PartitionTree) => PartitionPlan;

export interface PartitionHeuristicOptions {
  /** Max columns allowed in a single table (default: 1000) */
  maxCols?: number;
  /** Small fragment threshold: children with sumCol <= fragmentCols prefer merging into parent (default: 32) */
  fragmentCols?: number;
  /** Minimum total columns of a consecutive same-type sibling run to share a table (default: 64) */
  sharedGroupMinCols?: number;
  /** Minimum consecutive same-type siblings required to form a shared group (default: 2) */
  sharedGroupMinCount?: number;
}

export interface PartitionResult {
  /** Rewritten ComponentIR array ready for flattenProgram */
  components: ComponentIR[];
  /** Finalized PartitionTrees (each maps 1-to-1 to a table) */
  trees: PartitionTree[];
}

function sameGuard(a?: HostGuardIR, b?: HostGuardIR): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.branchId === b.branchId && a.state === b.state;
}

/**
 * Determine whether two consecutive component siblings can safely share a single table:
 * - Same componentName, guard, parentHostId, providerId
 * - Same prop keys & identical reactive / event prop expressions (static/plain props may differ!)
 */
export function canShareSiblings(a: FiberNode, b: FiberNode): boolean {
  if (a.kind !== "component" || b.kind !== "component") return false;
  if (a.componentName !== b.componentName) return false;
  const irA = a.childIR;
  const irB = b.childIR;
  const comp = a.comp;
  if (!irA || !irB || !comp) return false;
  if (irA.parentHostId !== irB.parentHostId) return false;
  if (irA.providerId !== irB.providerId) return false;
  if (!sameGuard(irA.guard, irB.guard)) return false;
  if (irA.props.length !== irB.props.length) return false;

  const mapB = new Map<string, ChildPropIR>();
  for (const p of irB.props) mapB.set(p.propName, p);

  for (const pA of irA.props) {
    const pB = mapB.get(pA.propName);
    if (!pB) return false;
    if (Boolean(pA.isEvent) !== Boolean(pB.isEvent)) return false;
    if (pA.expr === pB.expr) continue;
    // Different expressions are only shareable for plain/static scalar props (not reactive/event)
    if (pA.isEvent) return false;
    const pType = comp.propTypes?.[pA.propName];
    if (pType?.kind === "reactive") return false;
    // If parent's own expression references a reactive binding, we only share when identical
    if (a.parent?.comp) {
      const parentReactive = new Set<string>();
      for (const at of a.parent.comp.atomics) parentReactive.add(at.name);
      for (const m of a.parent.comp.memos) parentReactive.add(m.name);
      if (parentReactive.has(pA.expr) || parentReactive.has(pB.expr)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Step 3 helper: bottom-up sumCol calculation.
 * - ref fiber -> sumCol = 0
 * - leaf fiber -> sumCol = selfCol
 * - internal fiber -> sumCol = selfCol + sum(child.sumCol)
 */
export function computeSumCol(node: FiberNode): number {
  if (node.kind === "ref") {
    node.sumCol = 0;
    return 0;
  }
  let total = node.selfCol;
  for (const child of node.children) {
    total += computeSumCol(child);
  }
  node.sumCol = total;
  return total;
}

/**
 * Default pluggable heuristic implementing the 3 core principles:
 * 1. Small fragment children (sumCol <= fragmentCols) merge into parent table.
 * 2. Large children that would push the table over maxCols are extracted into independent trees.
 * 3. Consecutive same-type siblings reaching medium+ total scale are extracted into ONE shared tree.
 */
export function createDefaultPartitionHeuristic(
  options: PartitionHeuristicOptions = {},
): PartitionHeuristic {
  const maxCols = options.maxCols ?? 1000;
  const fragmentCols = options.fragmentCols ?? 32;
  const sharedGroupMinCols = options.sharedGroupMinCols ?? 64;
  const sharedGroupMinCount = options.sharedGroupMinCount ?? 2;

  return function defaultPartitionHeuristic(tree: PartitionTree): PartitionPlan {
    // Fast path: whole tree fits comfortably and has no medium+ repeated sibling runs to deduplicate
    const extractions: PartitionAction[] = [];
    let currentTreeCols = tree.root.sumCol;

    // BFS over the tree
    const queue: FiberNode[] = [tree.root];
    let head = 0;

    while (head < queue.length) {
      const fiber = queue[head++];
      if (fiber.kind === "ref" || fiber.children.length === 0) continue;

      const extractedIds = new Set<number>();

      // Principle 3: Detect consecutive same-type siblings reaching medium+ scale -> shared tree
      let i = 0;
      while (i < fiber.children.length) {
        const first = fiber.children[i];
        if (first.kind !== "component") {
          i++;
          continue;
        }
        let j = i + 1;
        while (
          j < fiber.children.length &&
          canShareSiblings(first, fiber.children[j])
        ) {
          // Ensure they are also consecutive in templateOrder (no intervening host/if/for)
          const prevOrder = fiber.children[j - 1].templateOrderIdx;
          const curOrder = fiber.children[j].templateOrderIdx;
          if (
            prevOrder !== undefined &&
            curOrder !== undefined &&
            curOrder !== prevOrder + 1
          ) {
            break;
          }
          j++;
        }
        const runLen = j - i;
        if (runLen >= sharedGroupMinCount) {
          const run = fiber.children.slice(i, j);
          let runCols = 0;
          for (const c of run) runCols += c.sumCol;
          if (
            runCols >= sharedGroupMinCols ||
            (currentTreeCols > maxCols && runCols > fragmentCols)
          ) {
            extractions.push({ kind: "share", parent: fiber, children: run });
            for (const c of run) extractedIds.add(c.id);
            currentTreeCols -= runCols;
          }
        }
        i = j;
      }

      // Principle 2: If table still exceeds maxCols, extract largest non-fragment children first
      if (currentTreeCols > maxCols) {
        const remaining = fiber.children
          .filter((c) => c.kind === "component" && !extractedIds.has(c.id))
          .sort((a, b) => b.sumCol - a.sumCol);

        for (const child of remaining) {
          if (currentTreeCols <= maxCols) break;
          // Principle 1: keep small fragments merged in parent unless they alone are huge
          if (child.sumCol <= fragmentCols) continue;
          extractions.push({ kind: "extract", parent: fiber, child });
          extractedIds.add(child.id);
          currentTreeCols -= child.sumCol;
        }
      }

      // Continue BFS into children that were kept (merged) in this table
      for (const child of fiber.children) {
        if (child.kind === "component" && !extractedIds.has(child.id)) {
          queue.push(child);
        }
      }
    }

    return { extractions };
  };
}

/**
 * Dev-mode fine-grained partitioning heuristic:
 * - Consecutive same-type siblings that satisfy `canShareSiblings` are grouped into ONE shared table.
 * - Every other direct named child component is extracted into its own table (regardless of column count).
 * - Each extracted tree is recursively partitioned by the worklist loop, preserving strict single-parent
 *   O(1) cross-table addressing and deterministic `stableTableKey` paths for debugging and HMR.
 */
export function createDevPartitionHeuristic(): PartitionHeuristic {
  return function devPartitionHeuristic(tree: PartitionTree): PartitionPlan {
    const extractions: PartitionAction[] = [];
    const parent = tree.root;
    if (parent.kind === "ref" || parent.children.length === 0) {
      return { extractions };
    }

    let i = 0;
    while (i < parent.children.length) {
      const first = parent.children[i];
      if (first.kind !== "component") {
        i++;
        continue;
      }
      let j = i + 1;
      while (
        j < parent.children.length &&
        canShareSiblings(first, parent.children[j])
      ) {
        const prevOrder = parent.children[j - 1].templateOrderIdx;
        const curOrder = parent.children[j].templateOrderIdx;
        if (
          prevOrder !== undefined &&
          curOrder !== undefined &&
          curOrder !== prevOrder + 1
        ) {
          break;
        }
        j++;
      }
      if (j - i >= 2) {
        extractions.push({
          kind: "share",
          parent,
          children: parent.children.slice(i, j),
        });
      } else {
        extractions.push({ kind: "extract", parent, child: first });
      }
      i = j;
    }

    return { extractions };
  };
}

/**
 * Progressive Fiber-tree partitioning algorithm:
 * 1. Build a lightweight Fiber tree from ComponentIRs.
 * 2. Bottom-up DFS: extract every <List>/<For> subtree into its own PartitionTree, leaving a ref fiber.
 * 3. Bottom-up compute sumCol for every fiber in each tree (ref => 0).
 * 4. Worklist loop: for each tree, invoke the pluggable PartitionHeuristic, apply its plan
 *    (extracting large subtrees / shared consecutive sibling groups into new trees on the queue
 *    and replacing them with ref fibers) until the worklist is empty.
 * 5. Materialize rewritten ComponentIRs so flattenProgram builds 1 table per finalized PartitionTree.
 */
export function partitionProgram(
  components: ComponentIR[],
  entryName?: string,
  heuristicOption?: PartitionHeuristic | PartitionHeuristicOptions | false,
): PartitionResult {
  if (components.length === 0 || heuristicOption === false) {
    return { components, trees: [] };
  }

  const heuristic: PartitionHeuristic =
    typeof heuristicOption === "function"
      ? heuristicOption
      : createDefaultPartitionHeuristic(heuristicOption);

  const compMap = new Map<string, ComponentIR>();
  for (const c of components) compMap.set(c.name, c);

  // Locate entry component (same rule as flattenProgram)
  const childNames = new Set<string>();
  function markChildNames(ir: ComponentIR | ForLoopIR): void {
    for (const ch of ir.children ?? []) childNames.add(ch.componentName);
    for (const lp of ir.loops ?? []) markChildNames(lp);
  }
  for (const c of components) markChildNames(c);

  const rootComp =
    (entryName ? compMap.get(entryName) : undefined) ??
    components.find((c) => !childNames.has(c.name)) ??
    components[components.length - 1];

  let nextFiberId = 0;
  let nextTreeId = 0;

  // Step 1: Build lightweight Fiber tree (with recursion guard)
  function buildComponentFiber(
    comp: ComponentIR,
    ancestors: ReadonlySet<string>,
    childIR?: ChildComponentIR,
    childIndexInParent?: number,
    templateOrderIdx?: number,
    parent?: FiberNode,
  ): FiberNode {
    const node: FiberNode = {
      id: nextFiberId++,
      kind: "component",
      componentName: comp.name,
      comp,
      childIR,
      childIndexInParent,
      templateOrderIdx,
      children: [],
      selfCol: comp.atomics.length + comp.memos.length,
      sumCol: 0,
      parent,
    };

    const nextAncestors = new Set(ancestors);
    nextAncestors.add(comp.name);

    const order: TemplateOrderItemIR[] = comp.templateOrder ?? [
      ...(comp.children ?? []).map((_, index) => ({ kind: "child" as const, index })),
      ...(comp.loops ?? []).map((_, index) => ({ kind: "for" as const, index })),
    ];

    for (let ordIdx = 0; ordIdx < order.length; ordIdx++) {
      const item = order[ordIdx];
      if (item.kind === "child") {
        const chIR = comp.children?.[item.index];
        if (!chIR) continue;
        const chComp = compMap.get(chIR.componentName);
        if (!chComp || nextAncestors.has(chComp.name)) continue;
        node.children.push(
          buildComponentFiber(chComp, nextAncestors, chIR, item.index, ordIdx, node),
        );
      } else if (item.kind === "for") {
        const lpIR = comp.loops?.[item.index];
        if (!lpIR) continue;
        node.children.push(
          buildForFiber(lpIR, item.index, ordIdx, nextAncestors, node),
        );
      }
    }

    return node;
  }

  function buildForFiber(
    loopIR: ForLoopIR,
    loopIndexInParent: number,
    templateOrderIdx: number,
    ancestors: ReadonlySet<string>,
    parent: FiberNode,
  ): FiberNode {
    const node: FiberNode = {
      id: nextFiberId++,
      kind: "for",
      loopIR,
      loopIndexInParent,
      templateOrderIdx,
      children: [],
      selfCol: loopIR.atomics.length + loopIR.memos.length,
      sumCol: 0,
      parent,
    };

    const order: TemplateOrderItemIR[] = loopIR.templateOrder ?? [
      ...(loopIR.children ?? []).map((_, index) => ({ kind: "child" as const, index })),
      ...(loopIR.loops ?? []).map((_, index) => ({ kind: "for" as const, index })),
    ];

    for (let ordIdx = 0; ordIdx < order.length; ordIdx++) {
      const item = order[ordIdx];
      if (item.kind === "child") {
        const chIR = loopIR.children?.[item.index];
        if (!chIR) continue;
        const chComp = compMap.get(chIR.componentName);
        if (!chComp || ancestors.has(chComp.name)) continue;
        node.children.push(
          buildComponentFiber(chComp, ancestors, chIR, item.index, ordIdx, node),
        );
      } else if (item.kind === "for") {
        const nestedLp = loopIR.loops?.[item.index];
        if (!nestedLp) continue;
        node.children.push(
          buildForFiber(nestedLp, item.index, ordIdx, ancestors, node),
        );
      }
    }

    return node;
  }

  const rootFiber = buildComponentFiber(rootComp, new Set());

  // Step 2: Bottom-up DFS to extract every <List>/<For> subtree into its own tree, leaving a ref fiber
  const worklist: PartitionTree[] = [];

  function extractForSubtrees(node: FiberNode): void {
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      // Bottom-up: process descendants first
      extractForSubtrees(child);
      if (child.kind === "for") {
        const treeId = nextTreeId++;
        child.parent = undefined;
        worklist.push({ id: treeId, root: child, isFor: true, refCount: 1 });
        // Replace with a ref fiber in parent
        node.children[i] = {
          id: nextFiberId++,
          kind: "ref",
          loopIR: child.loopIR,
          loopIndexInParent: child.loopIndexInParent,
          templateOrderIdx: child.templateOrderIdx,
          children: [],
          selfCol: 0,
          sumCol: 0,
          refTreeId: treeId,
          parent: node,
        };
      }
    }
  }

  extractForSubtrees(rootFiber);

  const rootTree: PartitionTree = {
    id: nextTreeId++,
    root: rootFiber,
    isFor: false,
    refCount: 1,
  };
  worklist.unshift(rootTree);

  // Step 3: Compute sumCol for every tree currently in worklist
  for (const t of worklist) {
    computeSumCol(t.root);
  }

  // Step 4: Worklist loop — invoke pluggable heuristic until queue is empty
  const finalizedTrees: PartitionTree[] = [];
  const extractedTreeById = new Map<number, PartitionTree>();
  // Track static/shared extractions performed on each ComponentIR instance (by fiber.id)
  interface MaterializedRef {
    kind: "extract" | "share";
    children: FiberNode[];
    targetTreeId: number;
  }
  const refsByParentFiber = new Map<number, MaterializedRef[]>();

  let qHead = 0;
  while (qHead < worklist.length) {
    const tree = worklist[qHead++];
    computeSumCol(tree.root);

    const plan = heuristic(tree);
    if (plan.extractions.length > 0) {
      for (const action of plan.extractions) {
        if (action.kind === "extract") {
          const { parent, child } = action;
          const idx = parent.children.indexOf(child);
          if (idx === -1) continue;

          const newTreeId = nextTreeId++;
          child.parent = undefined;
          const newTree: PartitionTree = {
            id: newTreeId,
            root: child,
            isFor: false,
            refCount: 1,
          };
          computeSumCol(newTree.root);
          worklist.push(newTree);
          extractedTreeById.set(newTreeId, newTree);

          parent.children[idx] = {
            id: nextFiberId++,
            kind: "ref",
            componentName: child.componentName,
            childIR: child.childIR,
            childIndexInParent: child.childIndexInParent,
            templateOrderIdx: child.templateOrderIdx,
            children: [],
            selfCol: 0,
            sumCol: 0,
            refTreeId: newTreeId,
            parent,
          };

          const list = refsByParentFiber.get(parent.id) ?? [];
          list.push({ kind: "extract", children: [child], targetTreeId: newTreeId });
          refsByParentFiber.set(parent.id, list);
        } else if (action.kind === "share") {
          const { parent, children: group } = action;
          if (group.length === 0) continue;
          const rep = group[0];
          const newTreeId = nextTreeId++;
          rep.parent = undefined;
          const newTree: PartitionTree = {
            id: newTreeId,
            root: rep,
            isFor: false,
            refCount: group.length,
          };
          computeSumCol(newTree.root);
          worklist.push(newTree);
          extractedTreeById.set(newTreeId, newTree);

          for (const ch of group) {
            const idx = parent.children.indexOf(ch);
            if (idx === -1) continue;
            parent.children[idx] = {
              id: nextFiberId++,
              kind: "ref",
              componentName: ch.componentName,
              childIR: ch.childIR,
              childIndexInParent: ch.childIndexInParent,
              templateOrderIdx: ch.templateOrderIdx,
              children: [],
              selfCol: 0,
              sumCol: 0,
              refTreeId: newTreeId,
              parent,
            };
          }

          const list = refsByParentFiber.get(parent.id) ?? [];
          list.push({ kind: "share", children: group, targetTreeId: newTreeId });
          refsByParentFiber.set(parent.id, list);
        }
      }
      computeSumCol(tree.root);
    }

    finalizedTrees.push(tree);
  }

  // Fast exit if no static/shared extractions occurred at all
  if (refsByParentFiber.size === 0) {
    return { components, trees: finalizedTrees };
  }

  // Step 5: Materialize rewritten ComponentIRs for flattenProgram
  const newComponents = new Map<string, ComponentIR>();
  for (const c of components) {
    newComponents.set(c.name, c);
  }

  let synthCompSeq = 0;
  const treeCompName = new Map<number, string>();

  function inferLiteralExprType(expr: string): AtomicType | null {
    let ast: any;
    try {
      ast = parseSnippetWithOxc(expr, "expr").ast;
    } catch {
      return null;
    }
    if (!ast) return null;
    if (ast.type === "TemplateLiteral") return "string";
    if (ast.type === "Literal") {
      if (typeof ast.value === "string") return "string";
      if (typeof ast.value === "boolean") return "bool";
      if (typeof ast.value === "number") return "f64";
      return null;
    }
    if (
      ast.type === "UnaryExpression" &&
      (ast.operator === "-" || ast.operator === "+") &&
      ast.argument?.type === "Literal" &&
      typeof ast.argument.value === "number"
    ) {
      return "f64";
    }
    return null;
  }

  function inferStaticPropType(
    childComp: ComponentIR,
    propName: string,
    exprs: string[],
  ): AtomicType {
    const pt = childComp.propTypes?.[propName];
    if (pt?.scalarType) return pt.scalarType;
    const inferred = exprs.map(inferLiteralExprType);
    if (inferred.length > 0 && inferred[0] !== null && inferred.every((t) => t === inferred[0])) {
      return inferred[0];
    }
    return "string";
  }

  function buildSyntheticListItemsExpr(
    children: FiberNode[],
    capturedProps: ReadonlySet<string>,
  ): string {
    const itemNodes = children.map((c) => {
      if (capturedProps.size === 0) return b.obj([]);
      const props: Array<[string, any]> = [];
      for (const propName of capturedProps) {
        const val = c.childIR!.props.find((cp) => cp.propName === propName)!.expr;
        props.push([propName, parseSnippetWithOxc(val, "expr").ast]);
      }
      return b.obj(props);
    });
    return printExpr(b.arr(itemNodes));
  }

  /**
   * Clone a ComponentIR (or ForLoopIR) subtree, replacing any static/shared extractions
   * recorded on its FiberNodes with synthetic ForLoopIRs backed by fixed static Lists.
   */
  function materializeComponent(fiber: FiberNode, forceUniqueName: boolean): string {
    const orig = fiber.comp!;
    const hasOwnExtractions = refsByParentFiber.has(fiber.id);

    // Check if any kept (inline) descendant fiber has extractions
    let descendantModified = false;
    const rewrittenChildCompNames = new Map<number, string>();
    const rewrittenForLoops = new Map<number, ForLoopIR>();

    for (const ch of fiber.children) {
      if (ch.kind === "component") {
        const subName = materializeComponent(ch, false);
        if (subName !== ch.componentName) {
          descendantModified = true;
          rewrittenChildCompNames.set(ch.childIndexInParent!, subName);
        }
      } else if (ch.kind === "ref" && ch.loopIR && ch.refTreeId !== undefined) {
        // Extracted <For> tree from Step 2: check if anything inside it was split in Step 4
        const forTree = finalizedTrees.find((t) => t.id === ch.refTreeId);
        if (forTree) {
          const rewrittenLoop = materializeForLoop(forTree.root);
          if (rewrittenLoop !== ch.loopIR) {
            descendantModified = true;
            rewrittenForLoops.set(ch.loopIndexInParent!, rewrittenLoop);
          }
        }
      }
    }

    if (!hasOwnExtractions && !descendantModified && !forceUniqueName) {
      return orig.name;
    }

    const outName = forceUniqueName
      ? orig.name
      : `${orig.name}__p${synthCompSeq++}`;

    const lists: ListDeclIR[] = [...(orig.lists ?? [])];
    const init: InitStepIR[] = [...(orig.init ?? [])];
    const loops: ForLoopIR[] = (orig.loops ?? []).map((lp, idx) =>
      rewrittenForLoops.get(idx) ?? lp,
    );
    const children: ChildComponentIR[] = (orig.children ?? []).map((ch, idx) => {
      const subName = rewrittenChildCompNames.get(idx);
      return subName ? { ...ch, componentName: subName } : ch;
    });

    const baseOrder: TemplateOrderItemIR[] = orig.templateOrder
      ? [...orig.templateOrder]
      : [
          ...children.map((_, index) => ({ kind: "child" as const, index })),
          ...loops.map((_, index) => ({ kind: "for" as const, index })),
        ];

    const extractions = refsByParentFiber.get(fiber.id) ?? [];
    // Map templateOrderIdx -> replacement action (skip secondary members of a shared group)
    const replaceAtOrder = new Map<number, { loopIdx: number }>();
    const skipOrders = new Set<number>();

    for (const ref of extractions) {
      const targetTree = extractedTreeById.get(ref.targetTreeId)!;
      let targetCompName = treeCompName.get(ref.targetTreeId);
      if (!targetCompName) {
        targetCompName = materializeComponent(targetTree.root, false);
        treeCompName.set(ref.targetTreeId, targetCompName);
      }

      const first = ref.children[0];
      const firstIR = first.childIR!;
      const targetComp = newComponents.get(targetCompName)!;

      // Determine differing static props across shared group (if any)
      const fields: Array<{ name: string; type: AtomicType }> = [];
      const differingProps = new Set<string>();
      if (ref.kind === "share" && ref.children.length > 1) {
        for (const p of firstIR.props) {
          const exprs = ref.children.map(
            (c) => c.childIR!.props.find((cp) => cp.propName === p.propName)!.expr,
          );
          if (exprs.some((e) => e !== exprs[0])) {
            differingProps.add(p.propName);
            fields.push({
              name: p.propName,
              type: inferStaticPropType(targetComp, p.propName, exprs),
            });
          }
        }
      }

      const listIdx = lists.length;
      const listName = `__part_${listIdx}`;

      lists.push({
        name: listName,
        fields,
        initialItemsExpr: buildSyntheticListItemsExpr(ref.children, differingProps),
      });
      init.push({ kind: "list", index: listIdx });

      const rewrittenTemplateChild: ChildComponentIR = {
        id: firstIR.id,
        componentName: targetCompName,
        props: firstIR.props.map((p) =>
          differingProps.has(p.propName)
            ? { ...p, expr: `__ref.${p.propName}` }
            : p,
        ),
      };

      const loopIdx = loops.length;
      loops.push({
        id: `Part${loopIdx}`,
        itemName: "__ref",
        iterableExpr: listName,
        guard: firstIR.guard,
        parentHostId: firstIR.parentHostId,
        providerId: firstIR.providerId,
        partitionMeta: {
          kind: ref.kind,
          componentName: targetComp.origName ?? targetComp.name,
          ...(targetComp.sourceFile ? { sourceFile: targetComp.sourceFile } : {}),
          refCount: ref.children.length,
        },
        atomics: [],
        memos: [],
        effects: [],
        hosts: [],
        children: [rewrittenTemplateChild],
        templateOrder: [{ kind: "child", index: 0 }],
      });

      replaceAtOrder.set(first.templateOrderIdx!, { loopIdx });
      for (let k = 1; k < ref.children.length; k++) {
        skipOrders.add(ref.children[k].templateOrderIdx!);
      }
    }

    const nextOrder: TemplateOrderItemIR[] = [];
    for (let ordIdx = 0; ordIdx < baseOrder.length; ordIdx++) {
      if (skipOrders.has(ordIdx)) continue;
      const rep = replaceAtOrder.get(ordIdx);
      if (rep) {
        nextOrder.push({ kind: "for", index: rep.loopIdx });
      } else {
        nextOrder.push(baseOrder[ordIdx]);
      }
    }

    const rewritten: ComponentIR = {
      ...orig,
      name: outName,
      origName: orig.origName ?? orig.name,
      lists,
      init,
      loops,
      children,
      templateOrder: nextOrder,
    };
    newComponents.set(outName, rewritten);
    return outName;
  }

  function exprReferencesIdent(expr: string, ident?: string): boolean {
    if (!ident) return false;
    const { ast } = parseSnippetWithOxc(expr, "expr");
    const analyzed = analyze(ast);
    const scopeMap = analyzed.map;
    let currentScope: Scope = analyzed.scope;
    let found = false;
    walk(ast, {
      enter(node: any, parent: any) {
        if (found) {
          this.skip();
          return;
        }
        const nextScope = scopeMap.get(node);
        if (nextScope) currentScope = nextScope;
        if (
          node.type === "Identifier" &&
          node.name === ident &&
          isReference(node, parent) &&
          currentScope.find_owner(ident) === null
        ) {
          found = true;
          this.skip();
        }
      },
      leave(node: any) {
        if (scopeMap.get(node)) {
          currentScope = currentScope.parent ?? analyzed.scope;
        }
      },
    });
    return found;
  }

  function materializeForLoop(forFiber: FiberNode): ForLoopIR {
    const orig = forFiber.loopIR!;
    const extractions = refsByParentFiber.get(forFiber.id) ?? [];
    let modified = extractions.length > 0;
    const rewrittenChildren = [...(orig.children ?? [])];
    const rewrittenLoops = [...(orig.loops ?? [])];
    const lists: ListDeclIR[] = [...(orig.lists ?? [])];

    for (const ch of forFiber.children) {
      if (ch.kind === "component") {
        const subName = materializeComponent(ch, false);
        if (subName !== ch.componentName) {
          modified = true;
          rewrittenChildren[ch.childIndexInParent!] = {
            ...rewrittenChildren[ch.childIndexInParent!],
            componentName: subName,
          };
        }
      } else if (ch.kind === "ref" && ch.loopIR && ch.refTreeId !== undefined) {
        const nestedForTree = finalizedTrees.find((t) => t.id === ch.refTreeId);
        if (nestedForTree) {
          const nextLp = materializeForLoop(nestedForTree.root);
          if (nextLp !== ch.loopIR) {
            modified = true;
            rewrittenLoops[ch.loopIndexInParent!] = nextLp;
          }
        }
      }
    }

    if (!modified) return orig;

    if (extractions.length === 0) {
      return {
        ...orig,
        children: rewrittenChildren,
        loops: rewrittenLoops,
      };
    }

    const baseOrder: TemplateOrderItemIR[] = orig.templateOrder
      ? [...orig.templateOrder]
      : [
          ...(orig.branches ?? []).map((_, index) => ({ kind: "if" as const, index })),
          ...orig.hosts.map((_, index) => ({ kind: "host" as const, index })),
          ...rewrittenChildren.map((_, index) => ({ kind: "child" as const, index })),
          ...rewrittenLoops.map((_, index) => ({ kind: "for" as const, index })),
        ];

    const replaceAtOrder = new Map<number, { loopIdx: number }>();
    const skipOrders = new Set<number>();

    for (const ref of extractions) {
      const targetTree = extractedTreeById.get(ref.targetTreeId)!;
      let targetCompName = treeCompName.get(ref.targetTreeId);
      if (!targetCompName) {
        targetCompName = materializeComponent(targetTree.root, false);
        treeCompName.set(ref.targetTreeId, targetCompName);
      }

      const first = ref.children[0];
      const firstIR = first.childIR!;
      const targetComp = newComponents.get(targetCompName)!;

      // Capture props that differ across a shared group OR reference the enclosing <List>'s item/index
      const fields: Array<{ name: string; type: AtomicType }> = [];
      const capturedProps = new Set<string>();
      for (const p of firstIR.props) {
        if (p.isEvent) continue;
        const pType = targetComp.propTypes?.[p.propName];
        if (pType?.kind === "reactive") continue;
        const exprs = ref.children.map(
          (c) => c.childIR!.props.find((cp) => cp.propName === p.propName)!.expr,
        );
        const differs = ref.kind === "share" && ref.children.length > 1 && exprs.some((e) => e !== exprs[0]);
        const usesLoopVar = exprs.some(
          (e) =>
            exprReferencesIdent(e, orig.itemName) ||
            exprReferencesIdent(e, orig.indexName),
        );
        if (differs || usesLoopVar) {
          capturedProps.add(p.propName);
          fields.push({
            name: p.propName,
            type: inferStaticPropType(targetComp, p.propName, exprs),
          });
        }
      }

      const listIdx = lists.length;
      const listName = `__part_${listIdx}`;

      lists.push({
        name: listName,
        fields,
        initialItemsExpr: buildSyntheticListItemsExpr(ref.children, capturedProps),
      });

      const rewrittenTemplateChild: ChildComponentIR = {
        id: firstIR.id,
        componentName: targetCompName,
        props: firstIR.props.map((p) =>
          capturedProps.has(p.propName)
            ? { ...p, expr: `__ref.${p.propName}` }
            : p,
        ),
      };

      const loopIdx = rewrittenLoops.length;
      rewrittenLoops.push({
        id: `Part${loopIdx}`,
        itemName: "__ref",
        iterableExpr: listName,
        guard: firstIR.guard,
        parentHostId: firstIR.parentHostId,
        providerId: firstIR.providerId,
        partitionMeta: {
          kind: ref.kind,
          componentName: targetComp.origName ?? targetComp.name,
          ...(targetComp.sourceFile ? { sourceFile: targetComp.sourceFile } : {}),
          refCount: ref.children.length,
        },
        atomics: [],
        memos: [],
        effects: [],
        hosts: [],
        children: [rewrittenTemplateChild],
        templateOrder: [{ kind: "child", index: 0 }],
      });

      replaceAtOrder.set(first.templateOrderIdx!, { loopIdx });
      for (let k = 1; k < ref.children.length; k++) {
        skipOrders.add(ref.children[k].templateOrderIdx!);
      }
    }

    const nextOrder: TemplateOrderItemIR[] = [];
    for (let ordIdx = 0; ordIdx < baseOrder.length; ordIdx++) {
      if (skipOrders.has(ordIdx)) continue;
      const rep = replaceAtOrder.get(ordIdx);
      if (rep) {
        nextOrder.push({ kind: "for", index: rep.loopIdx });
      } else {
        nextOrder.push(baseOrder[ordIdx]);
      }
    }

    return {
      ...orig,
      lists,
      children: rewrittenChildren,
      loops: rewrittenLoops,
      templateOrder: nextOrder,
    };
  }

  // Materialize from the root tree (preserving root component's original name)
  materializeComponent(rootTree.root, true);

  return {
    components: [...newComponents.values()],
    trees: finalizedTrees,
  };
}
