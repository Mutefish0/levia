// node bench/entities.mjs [live count]
import { cpus } from "node:os";

const n = Number(process.argv[2] ?? 1_000_000);
if (!Number.isInteger(n) || n < 1000 || n % 4)
  throw Error("expected a multiple of four >= 1000");
console.log(process.version, process.versions.v8, cpus()[0].model, n);
const unconditional = process.argv.includes("--add");
const frames = process.argv.includes("--frames");
const chunks = process.argv.includes("--chunks");
const modes = chunks
  ? ["swap", "compactFree"]
  : ["swap", "holes", "compact", "order"];
if (frames) modes.push("compactFree");
let seed = 713;
function random(limit) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * limit);
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = random(i + 1);
    const v = a[i];
    a[i] = a[j];
    a[j] = v;
  }
  return a;
}
const parent = Int32Array.from({ length: n / 4 }, (_, i) => i & 31);
const old = parent.map((v, i) => v + (i & 1));
function table(mode) {
  const size = mode === "holes" ? 2 * n : n;
  const col = () => new Int32Array(size);
  return {
    mode,
    free: mode === "compactFree" ? new Uint32Array(n) : null,
    freeCount: 0,
    changes: [],
    hooks: [],
    run: null,
    end: n,
    x: col(),
    next: col(),
    prev: col(),
    p: col(),
    id: col(),
    row: new Int32Array(n),
    gen: new Uint32Array(n),
    order: new Int32Array(n),
    alive: new Uint8Array(size),
  };
}
function init(t, i, id) {
  t.row[id] = i;
  t.id[i] = id;
  t.p[i] = id >>> 2;
  t.x[i] = t.prev[i] = t.next[i] = (id + ++t.gen[id]) & 31;
}
function reset(t) {
  t.end = n;
  t.freeCount = 0;
  t.gen.fill(0);
  t.alive.fill(1, 0, n);
  for (let i = 0; i < n; i++) {
    init(t, i, i);
    t.order[i] = i;
  }
}
function move(t, to, from) {
  t.x[to] = t.x[from];
  t.prev[to] = t.prev[from];
  t.next[to] = t.next[from];
  t.p[to] = t.p[from];
  t.row[(t.id[to] = t.id[from])] = to;
}
// Each batch gives sorted logical deletion positions and the corresponding
// stable IDs. Reuse these IDs with new generations at the logical tail.
function mutate(t, { positions, ids }) {
  const k = ids.length;
  const first = positions[0];
  if (t.mode === "swap") {
    for (let i = 0; i < k; i++) {
      const dest = t.row[ids[i]];
      if (dest !== --t.end) move(t, dest, t.end);
    }
    for (let i = 0; i < k; i++) init(t, t.end++, ids[i]);
  } else if (t.mode === "holes") {
    for (let i = 0; i < k; i++) t.alive[t.row[ids[i]]] = 0;
    for (let i = 0; i < k; i++) {
      t.alive[t.end] = 1;
      init(t, t.end++, ids[i]);
    }
  } else {
    const dense = t.mode !== "order";
    // Reverse release keeps ID reuse and the parent access pattern identical
    // to the baseline. Only the allocator touches this stack.
    if (t.free) {
      for (let i = k - 1; i >= 0; i--) {
        const id = t.id[positions[i]];
        t.row[id] = -1;
        t.free[t.freeCount++] = id;
      }
    }
    if (k === 1) {
      if (dense) {
        t.x.copyWithin(first, first + 1);
        t.prev.copyWithin(first, first + 1);
        t.next.copyWithin(first, first + 1);
        t.p.copyWithin(first, first + 1);
        t.id.copyWithin(first, first + 1);
        for (let i = first; i < n - 1; i++) t.row[t.id[i]] = i;
      } else t.order.copyWithin(first, first + 1);
    } else {
      let dest = first,
        cut = 1;
      for (let i = first + 1; i < n; i++) {
        if (cut < k && i === positions[cut]) {
          cut++;
          continue;
        }
        if (dense) move(t, dest, i);
        else t.order[dest] = t.order[i];
        dest++;
      }
    }
    for (let i = 0; i < k; i++) {
      const id = t.free ? t.free[--t.freeCount] : ids[i];
      if (dense) init(t, n - k + i, id);
      else {
        t.order[n - k + i] = id;
        init(t, id, id);
      }
    }
  }
}
function kernel(t) {
  const index = t.mode === "order" ? "order[i]" : "i";
  const skip = t.mode === "holes" ? "if (!alive[i]) continue;" : "";
  return new Function(
    "t",
    "parent",
    "old",
    `
    return function hooks_${t.mode}(end) {
      const {x,next,p,order,alive}=t;
      for(let i=0;i<end;i++){
        ${skip}
        const row=${index};
        const j=p[row];
        ${unconditional ? "" : "if(!Object.is(parent[j],old[j]))"} next[row]=x[row]+parent[j];
      }
    }`,
  )(t, parent, old);
}
function workload(k, cycles, start = n / 2) {
  let expected = Int32Array.from({ length: n }, (_, i) => i);
  const gen = new Uint32Array(n).fill(1);
  const batches = [];
  for (let c = 0; c < cycles; c++) {
    const positions =
      k === 1
        ? Int32Array.of(start)
        : shuffle(Int32Array.from({ length: n }, (_, i) => i))
            .slice(0, k)
            .sort();
    const ids = positions.map((i) => expected[i]);
    for (const id of ids) gen[id]++;
    const next = new Int32Array(n);
    for (let i = 0, j = 0; i < n; i++) {
      if (j < k && positions[j] === i) j++;
      else next[i - j] = expected[i];
    }
    next.set(ids, n - k);
    expected = next;
    batches.push({ positions, ids });
  }
  return { expected, gen, batches };
}
function verify(t, { expected, gen }) {
  let count = 0;
  for (let i = 0; i < t.end; i++) {
    if (t.mode === "holes" && !t.alive[i]) continue;
    const r = t.mode === "order" ? t.order[i] : i;
    const id = t.id[r],
      p = id >>> 2,
      x = (id + gen[id]) & 31;
    if (
      (t.mode !== "swap" && id !== expected[count]) ||
      t.row[id] !== r ||
      t.gen[id] !== gen[id] ||
      t.p[r] !== p ||
      t.x[r] !== x ||
      t.prev[r] !== x ||
      t.next[r] !== x + (unconditional || p & 1 ? parent[p] : 0)
    )
      throw Error(t.mode + " row " + r);
    count++;
  }
  if (t.freeCount || count !== n) throw Error("count");
}
const tables = modes.map(table);
const reps = Math.ceil(3_000_000 / n);
for (const t of tables) {
  reset(t);
  t.run = kernel(t);
  for (let i = 0; i < 500; i++) t.run(128);
  for (let i = 0; i < 30; i++) t.run(n);
}
function median(a) {
  a.sort((a, b) => a - b);
  return a[Math.floor(a.length / 2)].toFixed(6);
}
if (chunks) {
  const { runChunks } = await import("./entity-chunks.mjs");
  runChunks({
    tables,
    n,
    reset,
    mutate,
    shuffle,
    workload,
    verify,
    parent,
    old,
    unconditional,
  });
} else if (frames) {
  const { runFrames } = await import("./entity-frames.mjs");
  runFrames({ tables, n, reset, mutate, shuffle, workload, verify });
} else
  for (const [label, k, cycles] of [
    ["middle", 1, 1],
    ["1%", Math.floor(n / 100), 1],
    ["20%", Math.floor(n / 5), 1],
    ["5x20%", Math.floor(n / 5), 5],
  ]) {
    const w = workload(k, cycles);
    for (const t of tables) {
      t.changes = [];
      t.hooks = [];
    }
    for (let round = -4; round < 11; round++) {
      if (round === 0) console.log("BEGIN", label);
      for (const t of shuffle(tables.slice())) {
        reset(t);
        const start = performance.now();
        for (const b of w.batches) mutate(t, b);
        const elapsed = performance.now() - start;
        t.run(t.end);
        const before = performance.now();
        for (let i = 0; i < reps; i++) t.run(t.end);
        const scan = (performance.now() - before) / reps;
        verify(t, w);
        if (round >= 0) {
          t.changes.push(elapsed / cycles);
          t.hooks.push(scan);
        }
      }
    }
    for (const t of tables)
      console.log(label, t.mode, median(t.changes), median(t.hooks));
  }
