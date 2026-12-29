import { coerceExpr } from "../plan.js";
import type { EmitContext } from "./types.js";
import { emitAncestorIdCopies } from "./helpers.js";

export function emitRowMutations(ctx: EmitContext): void {
  const { tables, tableDirtyWords, tableHasGuardedHosts } = ctx.optimized;
  const { lines, disposeNames } = ctx;
  const { tableClearContainerMeta } = ctx.templatePlan;

  // 3. Stage 2: registerRowMutations (INSERT / DELETE / TRUNCATE)
  const loopTables = tables.filter((t) => t.isLoop);
  if (loopTables.length > 0) {
    const dName = `__dispose_mutations`;
    disposeNames.push(dName);
    lines.push(`const ${dName} = registerRowMutations(() => {`);
    for (const lt of loopTables) {
      const ownerTable = tables[lt.listOwnerTableIdx!];
      lines.push(`  for (let __pr = 0; __pr < ${ownerTable.archVar}.count; __pr++) {`);
      lines.push(`    const __pid = ${ownerTable.archVar}.rowToId[__pr];`);
      lines.push(`    const __pState = ${ownerTable.archVar}.cols.__state[__pr];`);
      lines.push(`    const __lst = ${ownerTable.archVar}.cols.${lt.listColName}[__pr];`);
      lines.push(`    if (!__lst) continue;`);
      lines.push(`    if (__pState === 3) {`);
      lines.push(`      for (let __cr = 0; __cr < ${lt.archVar}.count; __cr++) {`);
      lines.push(`        if (${lt.archVar}.cols.__parentId[__cr] === __pid) { ${lt.archVar}.cols.__state[__cr] = 3; ${lt.name}_hasLifecycle = true; }`);
      lines.push(`      }`);
      lines.push(`      continue;`);
      lines.push(`    }`);
      lines.push(`    const __batch = __lst.applyCommands();`);
      lines.push(`    for (let __i = 0; __i < __batch.removed.length; __i++) {`);
      lines.push(`      const __eid = ${lt.name}_itemToEntity.get(__batch.removed[__i]);`);
      lines.push(`      if (__eid !== undefined && ${lt.archVar}.alive[__eid] !== 0) {`);
      lines.push(`        ${lt.archVar}.cols.__state[${lt.archVar}.idToRow[__eid]] = 3;`);
      lines.push(`        ${lt.name}_hasLifecycle = true;`);
      lines.push(`      }`);
      lines.push(`    }`);
      if (lt.hasListIndex) {
        lines.push(`    const __baseIdx = __batch.order.length - __batch.added.length;`);
      }
      lines.push(`    if (__batch.added.length > 0) ${lt.archVar}.reserve(${lt.archVar}.count + __batch.added.length);`);
      lines.push(`    for (let __i = 0; __i < __batch.added.length; __i++) {`);
      lines.push(`      const __item = __batch.added[__i];`);
      lines.push(`      const __eid = ${lt.archVar}.alloc();`);
      lines.push(`      const __cr = ${lt.archVar}.idToRow[__eid];`);
      lines.push(`      ${lt.name}_itemToEntity.set(__item.id, __eid);`);
      lines.push(`      ${lt.archVar}.cols.__parentId[__cr] = __pid;`);
      for (const copyLine of emitAncestorIdCopies(ctx, lt, ownerTable, "__cr", "__pr", "      ")) {
        lines.push(copyLine);
      }
      lines.push(`      ${lt.archVar}.cols.__listItemId[__cr] = __item.id;`);
      if (lt.hasListIndex) {
        lines.push(`      ${lt.archVar}.cols.__listIndex[__cr] = __baseIdx + __i;`);
      }
      for (const f of lt.itemFields ?? []) {
        const coerced = coerceExpr(f.type, `__item.${f.name}`);
        lines.push(`      ${lt.archVar}.cols.__item_${f.name}[__cr] = ${coerced};`);
      }
      const ltDirtyWords = tableDirtyWords.get(lt.index) ?? 0;
      for (let w = 0; w < ltDirtyWords; w++) {
        lines.push(`      ${lt.archVar}.cols.__hostDirty${w}[__cr] = 0;`);
      }
      lines.push(`      ${lt.archVar}.cols.__state[__cr] = 1;`);
      lines.push(`      ${lt.name}_hasLifecycle = true;`);
      lines.push(`    }`);
      if (lt.hasListIndex) {
        lines.push(`    if (__batch.removed.length > 0 && __batch.order.length > 0) {`);
        lines.push(`      for (let __i = 0; __i < __batch.order.length; __i++) {`);
        lines.push(`        const __eid = ${lt.name}_itemToEntity.get(__batch.order[__i]);`);
        lines.push(`        if (__eid !== undefined && ${lt.archVar}.alive[__eid] !== 0) {`);
        lines.push(`          ${lt.archVar}.cols.__listIndex[${lt.archVar}.idToRow[__eid]] = __i;`);
        lines.push(`        }`);
        lines.push(`      }`);
        lines.push(`    } else if (__batch.swapped && __batch.swapped.length > 0) {`);
        lines.push(`      for (let __i = 0; __i < __batch.swapped.length; __i++) {`);
        lines.push(`        const __pair = __batch.swapped[__i];`);
        lines.push(`        const __eidA = ${lt.name}_itemToEntity.get(__pair[0]);`);
        lines.push(`        const __eidB = ${lt.name}_itemToEntity.get(__pair[1]);`);
        lines.push(`        if (__eidA !== undefined && __eidB !== undefined && ${lt.archVar}.alive[__eidA] !== 0 && ${lt.archVar}.alive[__eidB] !== 0) {`);
        lines.push(`          const __rA = ${lt.archVar}.idToRow[__eidA];`);
        lines.push(`          const __rB = ${lt.archVar}.idToRow[__eidB];`);
        lines.push(`          const __tmpIdx = ${lt.archVar}.cols.__listIndex[__rA];`);
        lines.push(`          ${lt.archVar}.cols.__listIndex[__rA] = ${lt.archVar}.cols.__listIndex[__rB];`);
        lines.push(`          ${lt.archVar}.cols.__listIndex[__rB] = __tmpIdx;`);
        lines.push(`        }`);
        lines.push(`      }`);
        lines.push(`    }`);
      }
      if (lt.hosts.some((h) => !h.parentHostCol)) {
        lines.push(`    if (__batch.swapped) {`);
        lines.push(`      for (let __i = 0; __i < __batch.swapped.length; __i++) {`);
        lines.push(`        const __pair = __batch.swapped[__i];`);
        lines.push(`        const __eidA = ${lt.name}_itemToEntity.get(__pair[0]);`);
        lines.push(`        const __eidB = ${lt.name}_itemToEntity.get(__pair[1]);`);
        lines.push(`        if (__eidA !== undefined && __eidB !== undefined && ${lt.archVar}.alive[__eidA] !== 0 && ${lt.archVar}.alive[__eidB] !== 0) {`);
        lines.push(`          ${lt.name}_pendingSwaps.push(__eidA, __eidB);`);
        lines.push(`          ${lt.name}_hasLifecycle = true;`);
        lines.push(`        }`);
        lines.push(`      }`);
        lines.push(`    }`);
      }
      lines.push(`  }`);
    }
    lines.push(`});`);
    lines.push("");
  }
}
