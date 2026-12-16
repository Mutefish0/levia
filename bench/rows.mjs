// node bench/rows.mjs [rows]
// node --trace-opt --trace-deopt --allow-natives-syntax bench/rows.mjs 1000000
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
// Flat AoS. Child stride 4: x, y, next, prev. Parent stride 2: current, prev.
// Keep the same Uint32Array of parent IDs as the SoA benchmark.
const loops = {
  read: "sum += rows[4*i]",
  write: "rows[4*i+2] = (i & 31) + seed",
  add: "const j = 4*i; rows[j+2] = rows[j] + rows[j+1]",
  swap: "const j = 4*i; rows[j+3] = rows[j]; rows[j] = rows[j+2]",
  grouped: "const j = 4*i; rows[j+2] = rows[j] + parent[2*ids[i]]",
  shuffled: "const j = 4*i; rows[j+2] = rows[j] + parent[2*ids[i]]",
  effect:
    "const p = 2*ids[i], j = 4*i; if (!Object.is(parent[p+1], parent[p])) rows[j+2] = rows[j] + parent[p]",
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
function dataset([name, Type, bias], n, grouped, shuffled) {
  // Keep distinct Array allocation sites for packed integers and doubles.
  const rows = Type === Array ? (bias ? [] : []) : new Type(4 * n);
  const parent = Type === Array ? (bias ? [] : []) : new Type(n / 2);
  for (let i = 0; i < n; i++) {
    for (let f = 0; f < 4; f++) rows[4 * i + f] = ((i + f) & 31) + bias;
  }
  for (let p = 0; p < n / 4; p++) {
    const value = ((p + 4) & 31) + bias;
    parent[2 * p] = value;
    parent[2 * p + 1] = value + (p & 1);
  }
  if (inspect && Type === Array) {
    const check = new Function(
      "a",
      "return [%HasSmiElements(a),%HasDoubleElements(a),%HasHoleyElements(a)]",
    );
    for (const a of [rows, parent]) {
      const [smi, double, holey] = check(a);
      if (holey || (bias === 0 ? !smi : !double))
        throw Error("unexpected elements: " + name);
    }
    console.log(name, "smi,double,holey", check(rows), check(parent));
  }
  return { name, bias, n, rows, parent, grouped, shuffled };
}

// Distinct source and feedback per kernel. Dispatch happens outside the entity loop.
function kernel(d, op) {
  const { name, n, rows, parent, bias } = d;
  const ids = op === "shuffled" ? d.shuffled : d.grouped;
  const fn = new Function(
    "rows",
    "parent",
    "ids",
    `
    "use strict";
    return function row_${op}_${name}_${n}(seed,n) {
      let sum = 0;
      for (let i = 0; i < n; ++i) { ${loops[op]}; }
      return ${op === "read" ? "sum" : op === "swap" ? "rows[4*(seed & 255)+3] + rows[0]" : "rows[4*(seed & 255)+2]"};
    }`,
  )(rows, parent, ids);
  const seed = 1 + bias;
  // Warm up the whole function, including its return, before any long OSR loop.
  for (let i = 0; i < 100; i++) fn(seed, 64);
  const j = 4 * 7;
  const old = rows[j],
    input = rows[j + 2];
  if (op === "effect") for (let i = 0; i < n; i++) rows[4 * i + 2] = bias;
  const result = fn(seed, n);
  const ok = {
    read: () =>
      result === rows.reduce((a, b, i) => (i % 4 === 0 ? a + b : a), 0),
    write: () => rows[j + 2] === 7 + seed,
    add: () => rows[j + 2] === rows[j] + rows[j + 1],
    swap: () => rows[j + 3] === old && rows[j] === input,
    grouped: () => rows[j + 2] === rows[j] + parent[2 * ids[7]],
    effect: () =>
      rows[2] === bias && rows[j + 2] === rows[j] + parent[2 * ids[7]],
    shuffled: () => rows[j + 2] === rows[j] + parent[2 * ids[7]],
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
