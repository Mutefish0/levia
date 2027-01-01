// ============================================================================
// 1. Streaming Database Microtask Engine (Mini-DBSP Fixed-Point Scheduler)
//    Hot path (each step runs in its own microtask):
//      commitStaging -> applyRowMutations -> propagateDelta (operators)
//    When pending === true after propagateDelta, yield to next microtask.
//    When pending === false (fixed-point converged), finalize once:
//      beginCommit -> flushSinks -> endCommit -> runRowFinalizers -> compactTables
// ============================================================================

const stagingCommitHooks: Array<() => void> = [];
const rowMutationHooks: Array<() => void> = [];
const operators: Array<() => void> = [];
const sinkHooks: Array<() => void> = [];
const finalizerHooks: Array<() => void> = [];
const compactHooks: Array<() => void> = [];

const MAX_CONVERGE_PASSES = 100;

let pending = false;
let flushing = false;
let microtaskQueued = false;
let passDepth = 0;

function registerPhase(list: Array<() => void>, fn: () => void): () => void {
  list.push(fn);
  return () => {
    const idx = list.indexOf(fn);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
  };
}

function runList(list: Array<() => void>): void {
  for (let i = 0; i < list.length; i++) {
    list[i]();
  }
}

function drainMicrotask(): void {
  microtaskQueued = false;
  runFlushPass(true);
}

function finalizeCommit(): void {
  passDepth = 0;
  activeHostAdapter.beginCommit?.();
  try {
    runList(sinkHooks);
  } finally {
    activeHostAdapter.endCommit?.();
  }
  runList(finalizerHooks);
  runList(compactHooks);
}

function runDataflowStep(): void {
  pending = false;
  runList(stagingCommitHooks);
  runList(rowMutationHooks);
  runList(operators);

  if (pending) {
    passDepth++;
    if (passDepth > MAX_CONVERGE_PASSES) {
      passDepth = 0;
      pending = false;
      throw new Error(
        "[Levia] Maximum reactive pass depth exceeded (possible infinite effect loop).",
      );
    }
  }
}

function runFlushPass(queueNextMicrotask: boolean): void {
  if (flushing || !pending) return;
  flushing = true;
  try {
    runDataflowStep();
    if (!pending) {
      finalizeCommit();
    }
  } finally {
    flushing = false;
    if (queueNextMicrotask && pending && !microtaskQueued) {
      microtaskQueued = true;
      queueMicrotask(drainMicrotask);
    }
  }
}

export function isFlushing(): boolean {
  return flushing;
}

export function scheduleFlush(): void {
  pending = true;
  if (!flushing && !microtaskQueued) {
    microtaskQueued = true;
    queueMicrotask(drainMicrotask);
  }
}

/**
 * Execute a single streaming step synchronously.
 * Flushes sinks, finalizers, and table compaction only if converged (pending === false).
 */
export function flushPass(): void {
  runFlushPass(true);
}

/**
 * Synchronously drive steps until the dataflow reaches fixed-point convergence and sinks flush.
 */
export function flush(): void {
  while (pending && !flushing) {
    runFlushPass(false);
  }
  if (pending && !flushing && !microtaskQueued) {
    microtaskQueued = true;
    queueMicrotask(drainMicrotask);
  }
}

/**
 * Synchronously execute a sequence of steps, converging reactive dataflow after each step
 * without committing hosts in between, then commit hosts, finalizers, and compaction once at the end.
 */
export function flushSync(steps: readonly (() => void)[]): void {
  if (flushing) {
    throw new Error(
      "[Levia] flushSync() cannot be called while a flush is already in progress.",
    );
  }
  flushing = true;
  let didRunDataflow = false;
  try {
    for (let i = 0; i < steps.length; i++) {
      steps[i]();
      while (pending) {
        didRunDataflow = true;
        runDataflowStep();
      }
      passDepth = 0;
    }
  } finally {
    try {
      if (didRunDataflow) {
        finalizeCommit();
      }
    } finally {
      flushing = false;
      if (pending && !microtaskQueued) {
        microtaskQueued = true;
        queueMicrotask(drainMicrotask);
      }
    }
  }
}

export function registerStagingCommit(fn: () => void): () => void {
  return registerPhase(stagingCommitHooks, fn);
}

export function registerRowMutations(fn: () => void): () => void {
  return registerPhase(rowMutationHooks, fn);
}

export function defineOperator(fn: () => void): () => void {
  return registerPhase(operators, fn);
}

export function registerSink(fn: () => void): () => void {
  return registerPhase(sinkHooks, fn);
}

export function registerFinalizer(fn: () => void): () => void {
  return registerPhase(finalizerHooks, fn);
}

export function registerCompact(fn: () => void): () => void {
  return registerPhase(compactHooks, fn);
}

// ============================================================================
// 1.5 Root Mount Scope (for SolidJS-style render() -> dispose())
// ============================================================================

let activeMountUnmounts: Array<() => void> | null = null;

export type HmrRemountFn = (
  nextCode: () => unknown,
  beforeMount?: () => void,
) => void;
let activeMountRemount: HmrRemountFn | null = null;
let hmrPreservingHosts = false;

export function isHmrPreservingHosts(): boolean {
  return hmrPreservingHosts;
}

export function setHmrPreservingHosts(v: boolean): void {
  hmrPreservingHosts = v;
}

export function hmrClearHostProp(host: any, key: string): void {
  if (!host) return;
  if (
    "props" in host &&
    typeof host.props === "object" &&
    host.props !== null &&
    !("nodeType" in host)
  ) {
    delete host.props[key];
    return;
  }
  if (host.nodeType === 3) {
    if (key === "textContent" || key === "text") host.nodeValue = "";
    return;
  }
  if (
    key.length > 2 &&
    key.charCodeAt(0) === 111 &&
    key.charCodeAt(1) === 110 &&
    key.charCodeAt(2) >= 65 &&
    key.charCodeAt(2) <= 90
  ) {
    const ev = key.slice(2).toLowerCase();
    host[`$$${ev}`] = null;
    host[`$$${ev}Id`] = undefined;
    host[`$$${ev}Gen`] = undefined;
    return;
  }
  if (key === "className" || key === "class") {
    host.className = "";
  } else if (key === "style") {
    if (host.style) host.style.cssText = "";
  } else if (key === "textContent" || key === "text") {
    host.textContent = "";
  } else if (typeof host.removeAttribute === "function") {
    host.removeAttribute(key);
  }
}

export function hmrPlaceReusedHost(
  host: any,
  parent: any,
  before: any,
  cursors: Map<any, any>,
): void {
  if (!host || !parent || typeof parent.insertBefore !== "function") return;
  if (before != null) {
    if (host.parentNode !== parent || host.nextSibling !== before) {
      parent.insertBefore(host, before);
    }
    return;
  }
  const hasCursor = cursors.has(parent);
  const expected = hasCursor ? cursors.get(parent) : parent.firstChild;
  if (host === expected) {
    cursors.set(parent, host.nextSibling);
    return;
  }
  parent.insertBefore(host, expected ?? null);
  cursors.set(parent, host.nextSibling);
}

export function registerRootUnmount(fn: () => void): void {
  if (activeMountUnmounts !== null) {
    activeMountUnmounts.push(fn);
  }
}

export function getActiveMountRemount(): HmrRemountFn | null {
  return activeMountRemount;
}

export function runWithMountScope<T>(
  fn: () => T,
  remount?: HmrRemountFn,
): {
  result: T;
  unmounts: Array<() => void>;
} {
  const prev = activeMountUnmounts;
  const prevRemount = activeMountRemount;
  const unmounts: Array<() => void> = [];
  activeMountUnmounts = unmounts;
  activeMountRemount = remount ?? null;
  try {
    const result = fn();
    return { result, unmounts };
  } finally {
    activeMountUnmounts = prev;
    activeMountRemount = prevRemount;
  }
}

// ============================================================================
// 2. Dense Columnar Table (SoA + Swap-Delete + FreeList + Generational RowId)
// ============================================================================

export type ScalarColType =
  | "bool"
  | "i8"
  | "u8"
  | "i32"
  | "u32"
  | "f32"
  | "f64"
  | "i64"
  | "u64"
  | "string";

export type AtomicType = ScalarColType;
export type ColumnType = ScalarColType | "ref";
export type TableSchema = Record<string, ColumnType>;

export type ColumnStorage<T extends ColumnType> = T extends "bool" | "u8"
  ? Uint8Array
  : T extends "i8"
    ? Int8Array
    : T extends "i32"
      ? Int32Array
      : T extends "u32"
        ? Uint32Array
        : T extends "f32"
          ? Float32Array
          : T extends "f64"
            ? Float64Array
            : T extends "i64"
              ? BigInt64Array
              : T extends "u64"
                ? BigUint64Array
                : T extends "string"
                  ? string[]
                  : any[];

export interface Table<S extends TableSchema = TableSchema> {
  readonly schema: S;
  readonly cols: { [K in keyof S]: ColumnStorage<S[K]> };
  readonly rowToId: Uint32Array;
  readonly idToRow: Int32Array;
  readonly alive: Uint8Array;
  readonly gen: Uint32Array;
  count: number;
  reserve(minCapacity: number): void;
  alloc(): number;
  free(id: number): number;
  reset(): void;
}

function allocateColumn(type: ColumnType, capacity: number): any {
  switch (type) {
    case "bool":
    case "u8":
      return new Uint8Array(capacity);
    case "i8":
      return new Int8Array(capacity);
    case "i32":
      return new Int32Array(capacity);
    case "u32":
      return new Uint32Array(capacity);
    case "f32":
      return new Float32Array(capacity);
    case "f64":
      return new Float64Array(capacity);
    case "i64":
      return new BigInt64Array(capacity);
    case "u64":
      return new BigUint64Array(capacity);
    case "string":
      return new Array(capacity).fill("");
    case "ref":
      return new Array(capacity).fill(null);
  }
}

export function createTable<S extends TableSchema>(
  schema: S,
  initialCapacity = 64,
): Table<S> {
  let capacity = Math.max(4, initialCapacity);
  let nextId = 0;
  let count = 0;
  const freeList: number[] = [];

  let rowToId = new Uint32Array(capacity);
  let idToRow = new Int32Array(capacity).fill(-1);
  let alive = new Uint8Array(capacity);
  let gen = new Uint32Array(capacity);

  const keys = Object.keys(schema) as Array<keyof S>;
  const cols = {} as { [K in keyof S]: ColumnStorage<S[K]> };

  for (const key of keys) {
    cols[key] = allocateColumn(schema[key], capacity);
  }

  function grow(minCapacity = capacity * 2): void {
    let nextCapacity = capacity;
    while (nextCapacity < minCapacity) nextCapacity *= 2;

    const nextRowToId = new Uint32Array(nextCapacity);
    nextRowToId.set(rowToId);
    rowToId = nextRowToId;
    (table as { rowToId: Uint32Array }).rowToId = nextRowToId;

    const nextIdToRow = new Int32Array(nextCapacity).fill(-1);
    nextIdToRow.set(idToRow);
    idToRow = nextIdToRow;
    (table as { idToRow: Int32Array }).idToRow = nextIdToRow;

    const nextAlive = new Uint8Array(nextCapacity);
    nextAlive.set(alive);
    alive = nextAlive;
    (table as { alive: Uint8Array }).alive = nextAlive;

    const nextGen = new Uint32Array(nextCapacity);
    nextGen.set(gen);
    gen = nextGen;
    (table as { gen: Uint32Array }).gen = nextGen;

    for (const key of keys) {
      const nextCol = allocateColumn(schema[key], nextCapacity);
      if (schema[key] === "ref" || schema[key] === "string") {
        const prevArr = cols[key] as unknown[];
        for (let i = 0; i < capacity; i++) {
          nextCol[i] = prevArr[i];
        }
      } else {
        (nextCol as any).set(cols[key] as any);
      }
      cols[key] = nextCol;
    }

    capacity = nextCapacity;
  }

  const table: Table<S> = {
    schema,
    cols,
    rowToId,
    idToRow,
    alive,
    gen,
    count: 0,

    reserve(minCapacity: number): void {
      if (minCapacity > capacity) {
        grow(minCapacity);
      }
    },

    alloc(): number {
      let id: number;
      if (freeList.length > 0) {
        id = freeList.pop()!;
      } else {
        if (nextId >= capacity) {
          grow();
        }
        id = nextId++;
      }
      if (count >= capacity) {
        grow();
      }
      const row = count++;
      table.count = count;
      rowToId[row] = id;
      idToRow[id] = row;
      alive[id] = 1;
      return id;
    },

    free(id: number): number {
      if (id < 0 || id >= nextId || alive[id] === 0) return -1;
      const row = idToRow[id];
      alive[id] = 0;
      gen[id]++;
      idToRow[id] = -1;
      freeList.push(id);

      const lastRow = --count;
      table.count = count;
      let movedId = -1;
      if (row !== lastRow) {
        movedId = rowToId[lastRow];
        for (const key of keys) {
          const col = cols[key] as any;
          col[row] = col[lastRow];
          if (schema[key] === "ref") {
            col[lastRow] = null;
          } else if (schema[key] === "string") {
            col[lastRow] = "";
          }
        }
        rowToId[row] = movedId;
        idToRow[movedId] = row;
      } else {
        for (const key of keys) {
          if (schema[key] === "ref") {
            (cols[key] as unknown[])[row] = null;
          } else if (schema[key] === "string") {
            (cols[key] as string[])[row] = "";
          }
        }
      }
      return movedId;
    },

    reset(): void {
      for (let r = 0; r < count; r++) {
        const id = rowToId[r];
        alive[id] = 0;
        gen[id]++;
        idToRow[id] = -1;
      }
      count = 0;
      table.count = 0;
      nextId = 0;
      freeList.length = 0;
      for (const key of keys) {
        const colType = schema[key];
        if (colType === "ref") {
          (cols[key] as unknown[]).fill(null);
        } else if (colType === "string") {
          (cols[key] as string[]).fill("");
        } else if (colType === "i64" || colType === "u64") {
          (cols[key] as BigInt64Array | BigUint64Array).fill(0n);
        } else {
          (cols[key] as any).fill(0);
        }
      }
    },
  };

  return table;
}

// ============================================================================
// 2.25 Zero-GC Adaptive Row Selection Vector (Mini-DBSP L2)
// ============================================================================

export interface RowSelection {
  rows: Uint32Array;
  count: number;
  all: boolean;
  mark(row: number, tableCount: number): void;
  markAll(): void;
  clear(): void;
}

export function createRowSelection(initialCapacity = 64): RowSelection {
  const initCap = Math.max(8, initialCapacity);
  let rows = new Uint32Array(initCap);
  let marks = new Uint8Array(initCap);

  const sel: RowSelection = {
    rows,
    count: 0,
    all: false,

    mark(row: number, tableCount: number): void {
      if (sel.all) return;
      if (row >= marks.length) {
        let nextCap = marks.length;
        while (nextCap <= row) nextCap *= 2;
        const nextMarks = new Uint8Array(nextCap);
        nextMarks.set(marks);
        marks = nextMarks;
      }
      if (marks[row] === 0) {
        const limit = tableCount > 16 ? tableCount >>> 3 : 2;
        if (sel.count >= limit) {
          for (let i = 0; i < sel.count; i++) marks[rows[i]] = 0;
          sel.count = 0;
          sel.all = true;
          return;
        }
        if (sel.count >= rows.length) {
          const nextRows = new Uint32Array(rows.length * 2);
          nextRows.set(rows);
          rows = nextRows;
          sel.rows = rows;
        }
        marks[row] = 1;
        rows[sel.count++] = row;
      }
    },

    markAll(): void {
      if (!sel.all) {
        for (let i = 0; i < sel.count; i++) marks[rows[i]] = 0;
        sel.count = 0;
        sel.all = true;
      }
    },

    clear(): void {
      for (let i = 0; i < sel.count; i++) marks[rows[i]] = 0;
      sel.count = 0;
      sel.all = false;
    },
  };

  return sel;
}

// ============================================================================
// 2.5 Dynamic List Runtime (Command Buffer + Stable EntityId)
// ============================================================================

export type ListFieldSpec = ReadonlyArray<{ readonly name: string; readonly type: AtomicType }>;

export interface ListChangeBatch<T extends { readonly id: number } = any> {
  readonly added: ReadonlyArray<T>;
  readonly removed: ReadonlyArray<number>;
  readonly swapped?: ReadonlyArray<readonly [number, number]>;
  readonly order: ReadonlyArray<number>;
}

export interface RuntimeList<T extends { readonly id: number } = any>
  extends Iterable<T> {
  readonly length: number;
  readonly at: (index: number) => T | undefined;
  readonly add: (value: Record<string, unknown>) => number;
  readonly remove: (id: number) => void;
  readonly swap: (idA: number, idB: number) => void;
  readonly clear: () => void;
  readonly items: ReadonlyMap<number, T>;
  readonly order: ReadonlyArray<number>;
  applyCommands(): ListChangeBatch<T>;
  dispose(): void;
}

function coerceAtomicRuntime(type: AtomicType, value: unknown): unknown {
  switch (type) {
    case "bool":
      return Boolean(value);
    case "i8":
      return ((value as number) << 24) >> 24;
    case "u8":
      return (value as number) & 0xff;
    case "i32":
      return (value as number) | 0;
    case "u32":
      return (value as number) >>> 0;
    case "f32":
      return Math.fround(value as number);
    case "f64":
      return +(value as number);
    case "i64":
      return BigInt.asIntN(64, value as bigint);
    case "u64":
      return BigInt.asUintN(64, value as bigint);
    case "string":
      return value == null ? "" : String(value);
  }
}

type ListCommand<T> =
  | { op: "add"; id: number; item: T }
  | { op: "remove"; id: number }
  | { op: "swap"; idA: number; idB: number }
  | { op: "clear" };

let globalListEntitySeq = 1;

export function createList<T extends { readonly id: number } = any>(
  fields: ListFieldSpec,
  initialItems?: readonly Record<string, unknown>[],
): RuntimeList<T> {
  const items = new Map<number, T>();
  let order: number[] = [];
  const commands: ListCommand<T>[] = [];
  let disposed = false;

  function makeItem(id: number, raw: Record<string, unknown>): T {
    if (raw && Object.prototype.hasOwnProperty.call(raw, "id") && raw.id !== undefined) {
      throw new Error(
        `[Levia] List item input must omit "id"; IDs are generated by the framework.`,
      );
    }
    const obj: Record<string, unknown> = { id };
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      obj[f.name] = coerceAtomicRuntime(f.type, raw[f.name]);
    }
    return obj as T;
  }

  if (initialItems) {
    for (let i = 0; i < initialItems.length; i++) {
      const id = globalListEntitySeq++;
      const item = makeItem(id, initialItems[i]);
      items.set(id, item);
      order.push(id);
    }
  }

  const add = (value: Record<string, unknown>): number => {
    if (disposed) return -1;
    const id = globalListEntitySeq++;
    const item = makeItem(id, value);
    commands.push({ op: "add", id, item });
    scheduleFlush();
    return id;
  };

  const remove = (id: number): void => {
    if (disposed) return;
    commands.push({ op: "remove", id });
    scheduleFlush();
  };

  const swap = (idA: number, idB: number): void => {
    if (disposed || idA === idB) return;
    commands.push({ op: "swap", idA, idB });
    scheduleFlush();
  };

  const clear = (): void => {
    if (disposed) return;
    commands.push({ op: "clear" });
    scheduleFlush();
  };

  const at = (index: number): T | undefined => {
    const id = order[index];
    return id === undefined ? undefined : items.get(id);
  };

  function applyCommands(): ListChangeBatch<T> {
    if (commands.length === 0) {
      return { added: [], removed: [], order };
    }
    const batch = commands.splice(0, commands.length);

    // Fast path 1: pure append-only batch (no remove/clear/swap) -> zero Set allocation!
    let hasNonAdd = false;
    for (let i = 0; i < batch.length; i++) {
      if (batch[i].op !== "add") {
        hasNonAdd = true;
        break;
      }
    }
    if (!hasNonAdd) {
      const added: T[] = new Array(batch.length);
      for (let i = 0; i < batch.length; i++) {
        const cmd = batch[i] as { op: "add"; id: number; item: T };
        items.set(cmd.id, cmd.item);
        order.push(cmd.id);
        added[i] = cmd.item;
      }
      return { added, removed: [], order };
    }

    // Fast path 2: single clear() command -> zero Set allocation!
    if (batch.length === 1 && batch[0].op === "clear") {
      const removed = order;
      items.clear();
      order = [];
      return { added: [], removed, order };
    }

    // Fast path 3: clear() followed purely by add() commands (e.g. replace1k / runLots) -> zero Set allocation!
    if (batch[0].op === "clear") {
      let restOnlyAdd = true;
      for (let i = 1; i < batch.length; i++) {
        if (batch[i].op !== "add") {
          restOnlyAdd = false;
          break;
        }
      }
      if (restOnlyAdd) {
        const removed = order;
        items.clear();
        order = new Array(batch.length - 1);
        const added: T[] = new Array(batch.length - 1);
        for (let i = 1; i < batch.length; i++) {
          const cmd = batch[i] as { op: "add"; id: number; item: T };
          items.set(cmd.id, cmd.item);
          order[i - 1] = cmd.id;
          added[i - 1] = cmd.item;
        }
        return { added, removed, order };
      }
    }

    const prevIds = new Set<number>(items.keys());
    let swapped: Array<[number, number]> | undefined;

    for (let i = 0; i < batch.length; i++) {
      const cmd = batch[i];
      if (cmd.op === "add") {
        items.set(cmd.id, cmd.item);
        order.push(cmd.id);
      } else if (cmd.op === "remove") {
        if (items.delete(cmd.id)) {
          const idx = order.indexOf(cmd.id);
          if (idx !== -1) order.splice(idx, 1);
        }
      } else if (cmd.op === "swap") {
        const idxA = order.indexOf(cmd.idA);
        const idxB = order.indexOf(cmd.idB);
        if (idxA !== -1 && idxB !== -1 && idxA !== idxB) {
          const tmp = order[idxA];
          order[idxA] = order[idxB];
          order[idxB] = tmp;
          if (prevIds.has(cmd.idA) && prevIds.has(cmd.idB)) {
            if (!swapped) swapped = [];
            swapped.push([cmd.idA, cmd.idB]);
          }
        }
      } else if (cmd.op === "clear") {
        items.clear();
        order = [];
        swapped = undefined;
      }
    }

    const added: T[] = [];
    for (let i = 0; i < order.length; i++) {
      const id = order[i];
      if (!prevIds.has(id)) {
        added.push(items.get(id)!);
      }
    }

    const removed: number[] = [];
    for (const id of prevIds) {
      if (!items.has(id)) {
        removed.push(id);
      }
    }

    return swapped ? { added, removed, swapped, order } : { added, removed, order };
  }

  return {
    get length() {
      return order.length;
    },
    at,
    add,
    remove,
    swap,
    clear,
    items,
    get order() {
      return order;
    },
    applyCommands,
    dispose() {
      disposed = true;
      commands.length = 0;
      items.clear();
      order = [];
    },
    [Symbol.iterator](): Iterator<T> {
      let i = 0;
      const snap = order.map((id) => items.get(id)!);
      return {
        next(): IteratorResult<T> {
          if (i < snap.length) {
            return { value: snap[i++], done: false };
          }
          return { value: undefined as any, done: true };
        },
      };
    },
  };
}

// ============================================================================
// 3. Pluggable Host Primitives (Default: Headless Object Host for Node Tests)
// ============================================================================

export interface HostNode {
  tag?: string;
  props: Record<string, unknown>;
  removed?: boolean;
}

export interface HostMountInfo<T = any> {
  /** Optional parent host for nested trees; flat/unordered renderers may ignore it. */
  readonly parent?: T | null;
  /** Optional logical insertion reference for ordered renderers; unordered renderers may ignore it. */
  readonly before?: T | null;
}

export interface HostTemplateNode {
  readonly tag: string;
  readonly props?: ReadonlyArray<readonly [string, string | boolean]>;
  readonly children?: readonly HostTemplateNode[];
  /** Slot index (0, 1, 2, ...) when compiled code needs a runtime handle to this node */
  readonly slot?: number;
}

export interface HostAdapter<T = any> {
  createHost(tag?: string, info?: HostMountInfo<T>): T;
  setHostProp(host: T, key: string, value: unknown): void;
  removeHost?(host: T): void;
  /** Optional ordered-renderer hook to swap two live host nodes in place without recreating them. */
  swapHosts?(hostA: T, hostB: T): void;
  /** Optional template-feature hook: compiles a pure HostTemplateNode blueprint into a fast instantiator. */
  createTemplate?(blueprint: HostTemplateNode): (slots?: T[]) => T;
  /** Optional template-feature hook: mounts an instantiated template root into its parent/anchor. */
  insertHost?(host: T, parent?: T | null, before?: T | null): void;
  /** Optional container-clear hook: removes all children of a container in one operation. */
  clearChildren?(parent: T): void;
  /** Called once right before commitHosts starts (renderer-level, not per-host). */
  beginCommit?(): void;
  /** Called once right after commitHosts finishes (renderer-level, not per-host). */
  endCommit?(): void;
}

export const defaultHostAdapter: HostAdapter<HostNode> = {
  createHost(tag?: string): HostNode {
    return tag ? { tag, props: {} } : { props: {} };
  },
  setHostProp(host: HostNode, key: string, value: unknown): void {
    host.props[key] = value;
  },
  removeHost(host: HostNode): void {
    host.removed = true;
  },
};

let activeHostAdapter: HostAdapter<any> = defaultHostAdapter;

export function setHostAdapter(adapter: HostAdapter<any>): HostAdapter<any> {
  const prev = activeHostAdapter;
  activeHostAdapter = adapter;
  return prev;
}

export function createHost(tag?: string, info?: HostMountInfo<any>): any {
  return activeHostAdapter.createHost(tag, info);
}

export function setHostProp(host: any, key: string, value: unknown): void {
  activeHostAdapter.setHostProp(host, key, value);
}

export function removeHost(host: any): void {
  activeHostAdapter.removeHost?.(host);
}

export function swapHosts(hostA: any, hostB: any): void {
  activeHostAdapter.swapHosts?.(hostA, hostB);
}

function instantiateBlueprintFallback(
  bp: HostTemplateNode,
  slots?: any[],
  parent?: any,
): any {
  const node = activeHostAdapter.createHost(
    bp.tag === "host" ? undefined : bp.tag,
    parent !== undefined ? { parent } : undefined,
  );
  if (bp.props) {
    for (let i = 0; i < bp.props.length; i++) {
      const pair = bp.props[i];
      activeHostAdapter.setHostProp(node, pair[0], pair[1]);
    }
  }
  if (slots && bp.slot !== undefined) {
    slots[bp.slot] = node;
  }
  if (bp.children) {
    for (let i = 0; i < bp.children.length; i++) {
      instantiateBlueprintFallback(bp.children[i], slots, node);
    }
  }
  return node;
}

export function createTemplate(
  blueprint: HostTemplateNode,
): (slots?: any[]) => any {
  let factory: ((slots?: any[]) => any) | null = null;
  let ownerAdapter: HostAdapter<any> | null = null;
  return (slots?: any[]) => {
    if (factory === null || ownerAdapter !== activeHostAdapter) {
      ownerAdapter = activeHostAdapter;
      factory = activeHostAdapter.createTemplate
        ? activeHostAdapter.createTemplate(blueprint)
        : (s?: any[]) => instantiateBlueprintFallback(blueprint, s);
    }
    return factory(slots);
  };
}

export function insertHost(host: any, parent?: any, before?: any): void {
  activeHostAdapter.insertHost?.(host, parent, before);
}

export function clearChildren(parent: any): void {
  activeHostAdapter.clearChildren?.(parent);
}

// ============================================================================
// 4. Compile-Time Reactive Primitives
// ============================================================================

import type { LeviaManagedAttributes } from "./primitives.js";
export * from "./primitives.js";

declare global {
  namespace JSX {
    type Element = any;
    type LibraryManagedAttributes<_C, P> = LeviaManagedAttributes<P>;
    interface ElementChildrenAttribute {
      children: {};
    }
    interface IntrinsicElements {
      host: Record<string, unknown>;
      [elemName: string]: Record<string, unknown>;
    }
  }
}
