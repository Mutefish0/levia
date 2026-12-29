import { extractStaticLiteral } from "../ast.js";
import type { CompilerBackend } from "../backend.js";
import type {
  FlattenedHost,
  FlattenedHostProp,
  OptimizedProgram,
} from "../plan.js";
import type {
  BlueprintNodeJson,
  HostTemplatePlan,
  HostTemplateSpec,
  TemplateNodeSpec,
} from "./types.js";

export function guardKeyOf(g?: { branchId: string; state: 1 | 2 }): string {
  return g ? `${g.branchId}:${g.state}` : "";
}

export function planHostTemplates(
  optimized: OptimizedProgram,
  backend: CompilerBackend,
  useTemplateFeature: boolean,
): HostTemplatePlan {
  const { tables, segments } = optimized;

  const hostTemplatesByRootKey = new Map<string, HostTemplateSpec>();
  const hostTemplateMemberToRootKey = new Map<string, string>();
  const tableRequiredHostCols = new Map<number, Set<string>>();
  const tableClearContainerMeta = new Map<
    number,
    { parentTableIdx: number; parentHostCol: string; rootHostCols: string[] }
  >();

  if (useTemplateFeature) {
    // 1. Identify which hosts MUST keep a table ref column
    for (const t of tables) {
      const req = new Set<string>();
      for (const h of t.hosts) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) req.add(h.colName);
      }
      for (const lt of tables) {
        if (lt.parentTableIdx === t.index) {
          if (lt.parentHostCol) req.add(lt.parentHostCol);
          if (lt.anchorHostCol) req.add(lt.anchorHostCol);
        }
      }
      for (const h of t.hosts) {
        if (h.nextSiblingHostCol) req.add(h.nextSiblingHostCol);
        if (h.parentHostCol) {
          const parentH = t.hosts.find((p) => p.colName === h.parentHostCol);
          if (
            parentH &&
            (parentH.segmentIdx !== h.segmentIdx ||
              guardKeyOf(parentH.guard) !== guardKeyOf(h.guard))
          ) {
            req.add(parentH.colName);
          }
        }
      }
      tableRequiredHostCols.set(t.index, req);
    }

    // 2. Group maximal static host subtrees per segment & guard into HostTemplateNode blueprints
    for (const seg of segments) {
      const t = tables[seg.tableIdx];
      const reqCols = tableRequiredHostCols.get(t.index)!;
      const segHostByCol = new Map<string, FlattenedHost>();
      const segChildren = new Map<string, FlattenedHost[]>();
      for (const h of seg.hosts) {
        segHostByCol.set(h.colName, h);
      }
      for (const h of seg.hosts) {
        if (!h.parentHostCol) continue;
        const p = segHostByCol.get(h.parentHostCol);
        if (!p || guardKeyOf(p.guard) !== guardKeyOf(h.guard)) continue;
        if (!p.tag || p.tag === "host" || p.tag === "#text") continue;
        let list = segChildren.get(p.colName);
        if (!list) {
          list = [];
          segChildren.set(p.colName, list);
        }
        list.push(h);
      }

      const isTemplateEligible = (h: FlattenedHost): boolean =>
        Boolean(h.tag && h.tag !== "host" && h.tag !== "#text");

      for (const h of seg.hosts) {
        if (!isTemplateEligible(h)) continue;
        const hasChildren = (segChildren.get(h.colName)?.length ?? 0) > 0;
        if (!hasChildren) continue;
        if (h.parentHostCol) {
          const p = segHostByCol.get(h.parentHostCol);
          if (p && guardKeyOf(p.guard) === guardKeyOf(h.guard) && isTemplateEligible(p)) {
            continue;
          }
        }

        reqCols.add(h.colName); // template root always keeps its ref column
        const nodes: TemplateNodeSpec[] = [];
        const rootKey = `${t.index}:${h.colName}`;
        let nextSlot = 0;

        const buildNode = (cur: FlattenedHost): BlueprintNodeJson => {
          const children = segChildren.get(cur.colName) ?? [];
          const staticProps: Array<[string, string | boolean]> = [];
          const runtimeProps: FlattenedHostProp[] = [];

          for (const p of cur.props) {
            if (!p.isEvent && !p.dynamicMeta) {
              const lit = extractStaticLiteral(p.mountCode);
              if (p.propName === "textContent" && children.length === 0 && typeof lit === "string") {
                staticProps.push(["textContent", lit]);
                continue;
              }
              if (
                p.propName !== "textContent" &&
                p.propName !== "text" &&
                (backend.canBakeTemplateProp
                  ? backend.canBakeTemplateProp(cur.tag ?? "host", p.propName)
                  : true) &&
                lit !== null
              ) {
                staticProps.push([p.propName, lit]);
                continue;
              }
            }
            runtimeProps.push(p);
          }

          const needsCol = reqCols.has(cur.colName);
          const slot = needsCol || runtimeProps.length > 0 ? nextSlot++ : -1;
          nodes.push({ host: cur, slot, runtimeProps, needsCol });

          const bp: BlueprintNodeJson = {
            tag: cur.tag ?? "host",
            ...(staticProps.length > 0 ? { props: staticProps } : {}),
            ...(slot >= 0 ? { slot } : {}),
          };
          if (children.length > 0) {
            bp.children = children.map((child) => {
              hostTemplateMemberToRootKey.set(`${t.index}:${child.colName}`, rootKey);
              return buildNode(child);
            });
          }
          return bp;
        };

        const blueprint = buildNode(h);
        const slotPropNames: string[][] = Array.from({ length: nextSlot }, () => []);
        for (const ns of nodes) {
          if (ns.slot >= 0) {
            slotPropNames[ns.slot] = ns.runtimeProps.map((p) => p.propName);
          }
        }
        hostTemplatesByRootKey.set(rootKey, {
          varName: `__tmpl_${t.name}_${h.colName}`,
          slotsVar: `__slots_${t.name}_${h.colName}`,
          slotCount: nextSlot,
          slotPropNames,
          tableIdx: t.index,
          root: h,
          isRoot: !t.isLoop && !h.parentHostCol && !h.guard,
          blueprint,
          nodes,
        });
      }
    }

    // Ensure non-template hosts keep their ref column
    for (const t of tables) {
      const reqCols = tableRequiredHostCols.get(t.index)!;
      for (const h of t.hosts) {
        if (!hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
          reqCols.add(h.colName);
        }
      }
    }

    // 3. Identify <List> tables that exclusively own their parent container (enabling clearChildren protocol)
    if (backend.emitClearChildren) {
      for (const t of tables) {
        if (!t.isLoop || !t.parentHostCol || t.parentTableIdx === undefined) continue;
        const pTable = tables[t.parentTableIdx];
        const hasOtherParentHostChild = pTable.hosts.some(
          (h) => h.parentHostCol === t.parentHostCol,
        );
        const hasOtherListSharingParent = tables.some(
          (other) =>
            other.index !== t.index &&
            other.parentTableIdx === t.parentTableIdx &&
            other.parentHostCol === t.parentHostCol,
        );
        const hasNestedFragmentList = tables.some(
          (other) => other.parentTableIdx === t.index && !other.parentHostCol,
        );
        if (!hasOtherParentHostChild && !hasOtherListSharingParent && !hasNestedFragmentList) {
          const rootHostCols = t.hosts
            .filter(
              (h) =>
                !h.parentHostCol &&
                !hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`),
            )
            .map((h) => h.colName);
          if (rootHostCols.length > 0) {
            tableClearContainerMeta.set(t.index, {
              parentTableIdx: t.parentTableIdx,
              parentHostCol: t.parentHostCol,
              rootHostCols,
            });
          }
        }
      }
    }
  }

  const hostHasTableCol = (tableIdx: number, colName: string): boolean => {
    if (!useTemplateFeature) return true;
    return tableRequiredHostCols.get(tableIdx)?.has(colName) ?? true;
  };

  return {
    hostTemplatesByRootKey,
    hostTemplateMemberToRootKey,
    tableRequiredHostCols,
    tableClearContainerMeta,
    hostHasTableCol,
  };
}
