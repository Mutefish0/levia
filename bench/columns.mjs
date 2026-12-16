// node bench/columns.mjs [rows]
// node --trace-opt --trace-deopt --allow-natives-syntax bench/columns.mjs 1000000
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";

const inspect = process.execArgv.includes("--allow-natives-syntax");
const rounds = 11;
const formats = [
  ["ArrayInt", Array, 0],
  ["Int8", Int8Array, 0],
  ["Int32", Int32Array, 0],
  ["ArrayDouble", Array, 0.25],
  ["Float64", Float64Array, 0.25],
  ["Float32", Float32Array, 0.25],
];
const loops = {
  read: "sum += x[i]",
  write: "next[i] = (i & 31) + seed",
  add: "next[i] = x[i] + y[i]",
  swap: "prev[i] = x[i]; x[i] = next[i]",
  grouped: "next[i] = x[i] + parent[ids[i]]",
  shuffled: "next[i] = x[i] + parent[ids[i]]",
  effect:
    "const p = ids[i]; if (!Object.is(parentPrev[p], parent[p])) next[i] = x[i] + parent[p]",
};

let state = 71829;
function random(limit) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor((state / 2 ** 32) * limit);
}
function shuffle(values) {
  for (let i = values.length - 1; i > 0; --i) {
    const j = random(i + 1);
    const tmp = values[i];
    values[i] = values[j];
    values[j] = tmp;
  }
  return values;
}
function column(Type, n, offset, bias) {
  // Separate allocation sites: a site that has seen doubles can preallocate
  // double elements even for later integer-only arrays.
  if (Type === Array && bias === 0) {
    const ints = [];
    for (let i = 0; i < n; i++) ints.push((i + offset) & 31);
    return ints;
  }
  const a = Type === Array ? [] : new Type(n);
  for (let i = 0; i < n; i++) {
    const value = ((i + offset) & 31) + bias;
    if (Type === Array) a.push(value);
    else a[i] = value;
  }
  return a;
}
function dataset([name, Type, bias], n, grouped, shuffled) {
  const x = column(Type, n, 0, bias);
  const next = column(Type, n, 2, bias);
  if (inspect && Type === Array) {
    const check = new Function(
      "a",
      "return [%HasSmiElements(a),%HasDoubleElements(a),%HasHoleyElements(a)]",
    );
    for (const a of [x, next]) {
      const [smi, double, holey] = check(a);
      if (holey || (bias === 0 ? !smi : !double))
        throw Error("unexpected elements: " + name);
    }
    console.log(name, "smi,double,holey", check(x), check(next));
  }
  const parent = column(Type, n / 4, 4, bias);
  const parentPrev = parent.slice();
  // Half of parents changed, four consecutive children per parent.
  for (let p = 1; p < parent.length; p += 2) parentPrev[p] += 1;
  return {
    name,
    bias,
    n,
    x,
    next,
    y: column(Type, n, 1, bias),
    prev: column(Type, n, 3, bias),
    parent,
    parentPrev,
    grouped,
    shuffled,
  };
}

// Distinct source and feedback per kernel. Dispatch happens outside the entity loop.
function kernel(d, op) {
  const { name, n, x, y, prev, next, parent, bias } = d;
  const ids = op === "shuffled" ? d.shuffled : d.grouped;
  const fn = new Function(
    "x",
    "y",
    "prev",
    "next",
    "parent",
    "parentPrev",
    "ids",
    `
    "use strict";
    return function col_${op}_${name}_${n}(seed,n) {
      let sum = 0;
      for (let i = 0; i < n; ++i) { ${loops[op]}; }
      return ${op === "read" ? "sum" : op === "swap" ? "prev[seed & 255] + x[0]" : "next[seed & 255]"};
    }`,
  )(x, y, prev, next, parent, d.parentPrev, ids);
  const seed = 1 + bias;
  // Warm up the whole function, including its return, before any long OSR loop.
  for (let i = 0; i < 100; i++) fn(seed, 64);
  const old = x[7],
    input = next[7];
  if (op === "effect") next.fill(bias);
  const result = fn(seed, n);
  const ok = {
    read: () => result === x.reduce((a, b) => a + b, 0),
    write: () => next[7] === 7 + seed,
    add: () => next[7] === x[7] + y[7],
    swap: () => prev[7] === old && x[7] === input,
    grouped: () => next[7] === x[7] + parent[ids[7]],
    effect: () => next[0] === bias && next[7] === x[7] + parent[ids[7]],
    shuffled: () => next[7] === x[7] + parent[ids[7]],
  };
  if (!ok[op]()) throw Error(fn.name);
  return { name, fn, seed, n, times: [] };
}
let checksum = 0;
function time(k, reps) {
  const { fn, seed, n } = k;
  let total = 0;
  const start = performance.now();
  for (let i = 0; i < reps; ++i) total += fn(seed + (i & 63), n);
  const ms = performance.now() - start;
  checksum += total;
  return ms;
}
function run(n) {
  if (!Number.isSafeInteger(n) || n < 256 || n % 4)
    throw Error("rows must be >=256 and divisible by 4");
  const ids = Uint32Array.from({ length: n }, (_, i) => i >>> 2);
  const mixed = shuffle(ids.slice());
  const data = formats.map((f) => dataset(f, n, ids, mixed));
  for (const op of Object.keys(loops)) {
    const cases = data.map((d) => kernel(d, op));
    for (const k of cases) {
      let reps = Math.max(12, Math.ceil(2e6 / n));
      time(k, reps);
      const ms = time(k, reps);
      k.reps = Math.max(3, Math.ceil((reps * 7) / Math.max(ms, 0.1)));
    }
    if (inspect) console.log("BEGIN", n, op);
    for (let r = 0; r < rounds; ++r) {
      for (const k of shuffle(cases.slice())) {
        k.times.push((time(k, k.reps) * 1e6) / (n * k.reps));
      }
    }
    for (const k of cases) {
      k.times.sort((a, b) => a - b);
      console.log(
        "RESULT",
        n,
        op,
        k.name,
        ...[1, 5, 9].map((i) => k.times[i].toFixed(3)),
      );
    }
  }
}
console.log(
  process.version,
  process.versions.v8,
  cpus()[0].model,
  "ns/row p10 median p90",
);
for (const n of process.argv.length > 2
  ? process.argv.slice(2).map(Number)
  : [16384, 1000000])
  run(n);
console.log("checksum", checksum);
