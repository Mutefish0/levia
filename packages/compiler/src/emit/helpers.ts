import type { SourceLoc } from "../ast-builder.js";
import type { HostGuardIR } from "../ir.js";
import {
  branchGenCol,
  coerceExpr,
  collectDepMasks,
  ensureAncestorIdCol,
  isExactInequalitySafe,
  makeRowAccessExpr,
  sameMaskMap,
  type ColumnRef,
  type DynamicHostPropMeta,
  type FlattenedHost,
  type TableSpec,
} from "../plan.js";
import type { EmitContext } from "./types.js";

export function emitAncestorIdCopies(
  ctx: EmitContext,
  childT: TableSpec,
  parentT: TableSpec,
  childRowVar: string,
  parentRowVar: string,
  indent: string,
): string[] {
  const out: string[] = [];
  for (const ancIdx of [...childT.ancestorIdCols].sort((a, b) => a - b)) {
    const srcCol =
      parentT.parentTableIdx === ancIdx ? "__parentId" : `__ancId_${ancIdx}`;
    out.push(
      `${indent}${childT.archVar}.cols.__ancId_${ancIdx}[${childRowVar}] = ${parentT.archVar}.cols.${srcCol}[${parentRowVar}];`,
    );
  }
  return out;
}

export function emitDepDiff(
  ctx: EmitContext,
  deps: ColumnRef[],
  fromTableIdx: number,
  opDepMasks?: Map<string, { tableIdx: number; wordIdx: number; mask: number }>,
): string {
  const { tables, tableColBits } = ctx.optimized;
  if (deps.length === 0) return "false";
  const rowDiff = deps
    .map((d) => {
      const prevAcc = makeRowAccessExpr(
        tables,
        d.tableIdx,
        fromTableIdx,
        `${d.colName}__prev`,
        "__r",
        "__id",
        false,
      );
      const currAcc = makeRowAccessExpr(
        tables,
        d.tableIdx,
        fromTableIdx,
        d.colName,
        "__r",
        "__id",
        false,
      );
      return isExactInequalitySafe(d.type)
        ? `${prevAcc} !== ${currAcc}`
        : `!Object.is(${prevAcc}, ${currAcc})`;
    })
    .join(" || ");

  if (opDepMasks) {
    const stepMasks = collectDepMasks(deps, tableColBits);
    if (stepMasks.size > 0 && !sameMaskMap(stepMasks, opDepMasks)) {
      const maskCond = [...stepMasks.values()]
        .map((m) => `(__dm_${m.tableIdx}_${m.wordIdx} & ${m.mask}) !== 0`)
        .join(" || ");
      return `(${maskCond}) && (${rowDiff})`;
    }
  }
  return rowDiff;
}

export function emitGuardCondition(
  table: TableSpec,
  guard: HostGuardIR | undefined,
  colSuffix = "",
): string {
  if (!guard) return "true";
  return `${table.archVar}.cols.${guard.branchId}${colSuffix}[__r] === ${guard.state}`;
}

export function emitCommittedDiff(
  table: TableSpec,
  meta: DynamicHostPropMeta,
  valExpr: string,
): string {
  const colAcc = `${table.archVar}.cols.${meta.committedColName}[__r]`;
  if (meta.isBoolCommitted) {
    return `(${colAcc} !== 0) !== (${valExpr})`;
  }
  if (
    meta.committedColType === "ref" ||
    meta.committedColType === "f32" ||
    meta.committedColType === "f64"
  ) {
    return `!Object.is(${colAcc}, ${valExpr})`;
  }
  return `${colAcc} !== ${valExpr}`;
}

export function emitCommittedWrite(
  table: TableSpec,
  meta: DynamicHostPropMeta,
  valExpr: string,
): string {
  const colAcc = `${table.archVar}.cols.${meta.committedColName}[__r]`;
  if (meta.isBoolCommitted) {
    return `${colAcc} = (${valExpr}) ? 1 : 0;`;
  }
  return `${colAcc} = ${valExpr};`;
}

export function emitHostCreate(
  ctx: EmitContext,
  table: TableSpec,
  h: FlattenedHost,
  mode: "mount" | "commit",
  indent: string,
  batchVar?: string,
  pushLine?: (text: string, loc?: SourceLoc) => void,
): string[] {
  const { tables } = ctx.optimized;
  const { backend, backendCtx, useTemplateFeature } = ctx;
  const { hostTemplatesByRootKey, hostTemplateMemberToRootKey } =
    ctx.templatePlan;
  const out: string[] = [];
  const emit = (text: string, loc?: SourceLoc) => {
    if (pushLine) pushLine(text, loc);
    else out.push(text);
  };
  if (h.guard) {
    const gCol = branchGenCol(h.guard.branchId, h.guard.state);
    emit(
      `${indent}const __myGen_${h.guard.branchId} = ${table.archVar}.cols.${gCol}[__r];`,
    );
  }

  let parentArg: string | undefined;
  let beforeArg: string | undefined;
  const declaredAncestorRows = new Map<number, string>();
  const ensureAncestorRow = (depth: number): string => {
    const existing = declaredAncestorRows.get(depth);
    if (existing) return existing;
    let targetT = table;
    for (let d = 0; d < depth; d++) {
      targetT = tables[targetT.parentTableIdx!];
    }
    const varName = depth === 1 ? "__pRow" : `__aRow_${targetT.index}`;
    const fkCol = depth === 1 ? "__parentId" : `__ancId_${targetT.index}`;
    emit(
      `${indent}const ${varName} = ${targetT.archVar}.idToRow[${table.archVar}.cols.${fkCol}[__r]];`,
    );
    declaredAncestorRows.set(depth, varName);
    return varName;
  };
  if (h.parentHostCol) {
    parentArg = `${table.archVar}.cols.${h.parentHostCol}[__r]`;
  } else if (table.isLoop) {
    let cur: typeof table = table;
    let depth = 0;
    while (cur.isLoop && cur.parentTableIdx !== undefined) {
      depth++;
      const pTable = tables[cur.parentTableIdx];
      if (cur.parentHostCol) {
        const rowVar = ensureAncestorRow(depth);
        parentArg = `${rowVar} >= 0 ? ${pTable.archVar}.cols.${cur.parentHostCol}[${rowVar}] : undefined`;
        break;
      }
      cur = pTable;
    }
  }
  if (mode === "commit" && h.nextSiblingHostCol) {
    beforeArg = `${table.archVar}.cols.${h.nextSiblingHostCol}[__r]`;
  } else if (mode === "commit" && table.isLoop && !h.parentHostCol) {
    let cur: typeof table = table;
    let depth = 0;
    while (cur.isLoop && cur.parentTableIdx !== undefined) {
      depth++;
      const pTable = tables[cur.parentTableIdx];
      if (cur.anchorHostCol) {
        const rowVar = ensureAncestorRow(depth);
        beforeArg = `${rowVar} >= 0 ? ${pTable.archVar}.cols.${cur.anchorHostCol}[${rowVar}] : null`;
        break;
      }
      if (cur.parentHostCol) break;
      cur = pTable;
    }
  }

  const tmpl = hostTemplatesByRootKey.get(`${table.index}:${h.colName}`);
  if (tmpl) {
    const inst = backend.emitInstantiateTemplate!(backendCtx, tmpl, "__h", indent);
    for (const l of inst.lines) emit(l);
    const clearWordMasks = new Map<string, number>();

    for (const ns of tmpl.nodes) {
      if (ns.slot < 0) continue;
      const nodeExpr = inst.slotExprs[ns.slot];
      for (const p of ns.runtimeProps) {
        const expr = mode === "mount" ? p.mountCode : p.sysCode;
        if (p.dynamicMeta) {
          const vName = `__v${p.dynamicMeta.propIdx}`;
          emit(`${indent}const ${vName} = ${expr};`, p.loc);
          emit(`${indent}${emitCommittedWrite(table, p.dynamicMeta, vName)}`, p.loc);
          emit(
            `${indent}${backend.emitSetProp(backendCtx, {
              hostExpr: nodeExpr,
              tag: ns.host.tag,
              propName: p.propName,
              valueExpr: vName,
              isEvent: p.isEvent,
              phase: "mount",
            })}`,
            p.loc,
          );
          clearWordMasks.set(
            p.dynamicMeta.dirtyColName,
            (clearWordMasks.get(p.dynamicMeta.dirtyColName) ?? 0) | p.dynamicMeta.bitMask,
          );
        } else {
          emit(
            `${indent}${backend.emitSetProp(backendCtx, {
              hostExpr: nodeExpr,
              tag: ns.host.tag,
              propName: p.propName,
              valueExpr: expr,
              isEvent: p.isEvent,
              phase: "mount",
            })}`,
            p.loc,
          );
        }
      }
      if (ns.needsCol) {
        emit(`${indent}${table.archVar}.cols.${ns.host.colName}[__r] = ${nodeExpr};`);
      }
    }

    for (const [dCol, mask] of clearWordMasks) {
      emit(`${indent}${table.archVar}.cols.${dCol}[__r] &= ~${mask};`);
    }
    for (const l of backend.emitInsertHost!(
      backendCtx,
      "__h",
      parentArg,
      beforeArg,
      indent,
      batchVar,
    )) {
      emit(l);
    }
    return out;
  }

  for (const l of backend.emitCreateHost(backendCtx, {
    targetVar: "__h",
    tag: h.tag,
    parentExpr: parentArg,
    beforeExpr: beforeArg,
    indent,
    batchVar,
  })) {
    emit(l);
  }
  const clearWordMasks = new Map<string, number>();
  for (const p of h.props) {
    const expr = mode === "mount" ? p.mountCode : p.sysCode;
    if (p.dynamicMeta) {
      const vName = `__v${p.dynamicMeta.propIdx}`;
      emit(`${indent}const ${vName} = ${expr};`, p.loc);
      emit(`${indent}${emitCommittedWrite(table, p.dynamicMeta, vName)}`, p.loc);
      emit(
        `${indent}${backend.emitSetProp(backendCtx, {
          hostExpr: "__h",
          tag: h.tag,
          propName: p.propName,
          valueExpr: vName,
          isEvent: p.isEvent,
          phase: "mount",
        })}`,
        p.loc,
      );
      clearWordMasks.set(
        p.dynamicMeta.dirtyColName,
        (clearWordMasks.get(p.dynamicMeta.dirtyColName) ?? 0) | p.dynamicMeta.bitMask,
      );
    } else {
      emit(
        `${indent}${backend.emitSetProp(backendCtx, {
          hostExpr: "__h",
          tag: h.tag,
          propName: p.propName,
          valueExpr: expr,
          isEvent: p.isEvent,
          phase: "mount",
        })}`,
        p.loc,
      );
    }
  }
  for (const [dCol, mask] of clearWordMasks) {
    emit(`${indent}${table.archVar}.cols.${dCol}[__r] &= ~${mask};`);
  }
  emit(`${indent}${table.archVar}.cols.${h.colName}[__r] = __h;`);
  return out;
}
