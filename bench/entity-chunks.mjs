// node bench/entities.mjs 1000000 --chunks
// A row handle encodes block and offset. Only mutation and validation decode it.
function create(n, size) {
  const pool = Array.from({ length: Math.ceil((2 * n) / size) }, (_, i) => {
    const col = () => new Int32Array(size);
    return {
      base: i * size,
      count: 0,
      id: col(),
      x: col(),
      prev: col(),
      next: col(),
      p: col(),
    };
  });
  return {
    size,
    pool,
    used: 0,
    row: new Int32Array(n),
    gen: new Uint32Array(n),
    free: new Uint32Array(n),
  };
}
function append(t, id) {
  let b = t.pool[t.used - 1];
  if (!b || b.count === t.size) {
    b = t.pool[t.used++];
    b.count = 0;
  }
  const i = b.count++;
  t.row[id] = b.base + i;
  b.id[i] = id;
  b.p[i] = id >>> 2;
  b.x[i] = b.prev[i] = b.next[i] = (id + ++t.gen[id]) & 31;
}
function resetChunks(t, n) {
  t.gen.fill(0);
  t.used = 0;
  for (let i = 0; i < n; i++) append(t, i);
}
function changeChunks(t, { ids }) {
  // Sorted logical removals visit each affected block once, including
  // partially filled blocks after earlier batches. Never pull from another block.
  let q = 0;
  while (q < ids.length) {
    const address = t.row[ids[q]];
    const b = t.pool[Math.floor(address / t.size)];
    let dest = address - b.base;
    const { id, x, prev, next, p, base, count } = b;
    for (let i = dest; i < count; i++) {
      const v = id[i];
      if (q < ids.length && v === ids[q]) {
        t.free[ids.length - 1 - q++] = v;
        t.row[v] = -1;
      } else {
        t.row[v] = base + dest;
        id[dest] = v;
        x[dest] = x[i];
        prev[dest] = prev[i];
        next[dest] = next[i];
        p[dest++] = p[i];
      }
    }
    b.count = dest;
  }
  for (let i = ids.length - 1; i >= 0; i--) append(t, t.free[i]);
}
function hooks_chunks_add(t, parent) {
  for (let c = 0; c < t.used; c++) {
    const { x, p, next, count } = t.pool[c];
    for (let i = 0; i < count; i++) next[i] = x[i] + parent[p[i]];
  }
}
function hooks_chunks(t, parent, old) {
  for (let c = 0; c < t.used; c++) {
    const { x, p, next, count } = t.pool[c];
    for (let i = 0; i < count; i++) {
      const j = p[i];
      if (!Object.is(parent[j], old[j])) next[i] = x[i] + parent[j];
    }
  }
}
function check(t, w, parent, all) {
  let k = 0;
  for (let c = 0; c < t.used; c++) {
    const b = t.pool[c];
    for (let i = 0; i < b.count; i++) {
      const id = b.id[i],
        p = id >>> 2,
        x = (id + w.gen[id]) & 31;
      if (
        id !== w.expected[k++] ||
        t.row[id] !== b.base + i ||
        t.gen[id] !== w.gen[id] ||
        b.x[i] !== x ||
        b.prev[i] !== x ||
        b.p[i] !== p ||
        b.next[i] !== x + (all || p & 1 ? parent[p] : 0)
      )
        throw Error("chunk mismatch " + k);
    }
  }
  if (k !== w.expected.length) throw Error("live count");
}
export function runChunks({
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
}) {
  const runners = tables.map((t) => ({
    name: t.mode,
    reset: () => reset(t),
    change: (b) => mutate(t, b),
    run: () => t.run(n),
    verify: (w) => verify(t, w),
    fill: () => 100,
  }));
  for (const size of [256, 1024, 4096]) {
    const t = create(n, size);
    runners.push({
      name: "chunk" + size,
      reset: () => resetChunks(t, n),
      change: (b) => changeChunks(t, b),
      run: unconditional
        ? () => hooks_chunks_add(t, parent)
        : () => hooks_chunks(t, parent, old),
      verify: (w) => check(t, w, parent, unconditional),
      fill: () => (100 * n) / (t.used * size),
    });
  }
  const rounds = 60;
  console.log(
    "scenario mode change50 hooks50 total50 total95 max over120Hz over60Hz fill%",
  );
  for (const [label, k, cycles] of [
    ["middle", 1, 1],
    ["100", 100, 1],
    ["1%", Math.floor(n / 100), 1],
    ["20%", Math.floor(n / 5), 1],
    ["fifth", Math.floor(n / 5), 5],
  ]) {
    const w = workload(k, cycles);
    const samples = new Map(runners.map((r) => [r, []]));
    for (let i = -8; i < rounds; i++) {
      if (i === 0) console.log("BEGIN", label);
      for (const r of shuffle(runners.slice())) {
        r.reset();
        for (let j = 0; j < cycles - 1; j++) r.change(w.batches[j]);
        const start = performance.now();
        r.change(w.batches[cycles - 1]);
        const mid = performance.now();
        r.run();
        const end = performance.now();
        r.verify(w);
        if (i >= 0) samples.get(r).push([mid - start, end - mid, end - start]);
      }
    }
    for (const [r, a] of samples) {
      const q = (col, f) =>
        a
          .map((v) => v[col])
          .sort((x, y) => x - y)
          [Math.ceil(rounds * f) - 1].toFixed(4);
      const over = (hz) => a.filter((v) => v[2] > 1000 / hz).length;
      console.log(
        label,
        r.name,
        q(0, 0.5),
        q(1, 0.5),
        q(2, 0.5),
        q(2, 0.95),
        q(2, 1),
        over(120),
        over(60),
        r.fill().toFixed(1),
      );
    }
  }
}
