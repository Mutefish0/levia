import { performance } from "node:perf_hooks";
import * as runtime from "../packages/runtime/dist/index.js";
import { compile } from "../packages/compiler/dist/parse.js";

function loadCompiled(code) {
  const rewritten = code.replace(
    /import\s*\{([^}]+)\}\s*from\s*["']levia-js["'];?/,
    (_, names) => `const { ${names} } = __runtime;`,
  );
  const exportsObj = {};
  const exportedNames = [];
  const body = rewritten
    .replace(/export\s+function\s+(\w+)/g, (_, name) => {
      exportedNames.push(name);
      return `function ${name}`;
    })
    .replace(/export\s+const\s+(\w+)/g, (_, name) => {
      exportedNames.push(name);
      return `const ${name}`;
    }) + "\n" + exportedNames.map((n) => `exports.${n} = ${n};`).join("\n");
  const fn = new Function("__runtime", "exports", body);
  fn(runtime, exportsObj);
  return exportsObj;
}

function bench(name, setup, step, warmup = 30, iters = 200) {
  const ctx = setup();
  for (let i = 0; i < warmup; i++) step(ctx, i);
  const samples = new Float64Array(iters);
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    step(ctx, warmup + i);
    samples[i] = performance.now() - t0;
  }
  ctx.cleanup();
  samples.sort();
  const p10 = samples[Math.floor(iters * 0.1)];
  const p50 = samples[Math.floor(iters * 0.5)];
  const p90 = samples[Math.floor(iters * 0.9)];
  const avg = samples.reduce((a, b) => a + b, 0) / iters;
  console.log(
    `${name.padEnd(46)} | p10=${p10.toFixed(3)}ms  p50=${p50.toFixed(3)}ms  p90=${p90.toFixed(3)}ms  avg=${avg.toFixed(3)}ms`,
  );
}

// Scenario A: 5-level nested <List> (6^5 = 7,776 leaf rows) reading Root Context `tick` + direct parent `value`
const deepRootContextSrc = `
import { createContext, useContext, useState, useMemo, useEffect, useList, List, type Reactive } from "levia-js";

const TickCtx = createContext<{ tick: Reactive<number> }>();
const sink = { sum: 0 };

function Layer5(props: { value: Reactive<number> }) {
  const { tick } = useContext(TickCtx);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  useEffect(() => {
    sink.sum = value;
  }, [value]);
  return <host />;
}

function Layer4(props: { value: Reactive<number> }) {
  const { tick } = useContext(TickCtx);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  const kids = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }, { k: 5 }]);
  return <List of={kids}>{(_it) => <Layer5 value={value} />}</List>;
}

function Layer3(props: { value: Reactive<number> }) {
  const { tick } = useContext(TickCtx);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  const kids = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }, { k: 5 }]);
  return <List of={kids}>{(_it) => <Layer4 value={value} />}</List>;
}

function Layer2(props: { value: Reactive<number> }) {
  const { tick } = useContext(TickCtx);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  const kids = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }, { k: 5 }]);
  return <List of={kids}>{(_it) => <Layer3 value={value} />}</List>;
}

function Layer1(props: { value: Reactive<number> }) {
  const { tick } = useContext(TickCtx);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  const kids = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }, { k: 5 }]);
  return <List of={kids}>{(_it) => <Layer2 value={value} />}</List>;
}

export function App() {
  const [tick, setTick] = useState<number>(0);
  const kids = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }, { k: 5 }]);
  return (
    <host onTick={() => { setTick(tick + 1); }}>
      <TickCtx.Provider tick={tick}>
        <List of={kids}>{(_it) => <Layer1 value={tick} />}</List>
      </TickCtx.Provider>
    </host>
  );
}
`;

// Scenario B: 4-level nested <List> where Level4 (8,192 rows) reads NON-ROOT Level1 (16 rows) via Context!
// Cannot use root [0] optimization because Level1 has 16 rows — pure test of __ancId O(1) vs 3-hop chain!
const nonRootAncestorSrc = `
import { createContext, useContext, useState, useMemo, useEffect, useList, List, type Reactive } from "levia-js";

const GroupCtx = createContext<{ groupVal: Reactive<number>; tick: Reactive<number> }>();
const sink = { sum: 0 };

function Level4() {
  const { groupVal, tick } = useContext(GroupCtx);
  const [acc, setAcc] = useState<number>(0);
  const out = useMemo<number>(() => acc + groupVal);
  useEffect(() => {
    if (tick > 0) setAcc(acc + groupVal);
  }, [tick]);
  useEffect(() => {
    sink.sum = out;
  }, [out]);
  return <host />;
}

function Level3() {
  const items = useList<{ k: number }>([
    { k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }, { k: 5 }, { k: 6 }, { k: 7 },
    { k: 8 }, { k: 9 }, { k: 10 }, { k: 11 }, { k: 12 }, { k: 13 }, { k: 14 }, { k: 15 },
    { k: 16 }, { k: 17 }, { k: 18 }, { k: 19 }, { k: 20 }, { k: 21 }, { k: 22 }, { k: 23 },
    { k: 24 }, { k: 25 }, { k: 26 }, { k: 27 }, { k: 28 }, { k: 29 }, { k: 30 }, { k: 31 },
  ]);
  return <List of={items}>{(_it) => <Level4 />}</List>;
}

function Level2() {
  const items = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }]);
  return <List of={items}>{(_it) => <Level3 />}</List>;
}

function Level1(props: { seed: number; tick: Reactive<number> }) {
  const [groupVal, setGroupVal] = useState<number>(props.seed);
  useEffect(() => {
    if (props.tick > 0) setGroupVal(groupVal + 1);
  }, [props.tick]);
  const items = useList<{ k: number }>([{ k: 0 }, { k: 1 }, { k: 2 }, { k: 3 }]);
  return (
    <GroupCtx.Provider groupVal={groupVal} tick={props.tick}>
      <List of={items}>{(_it) => <Level2 />}</List>
    </GroupCtx.Provider>
  );
}

export function App() {
  const [tick, setTick] = useState<number>(0);
  const groups = useList<{ seed: number }>([
    { seed: 1 }, { seed: 2 }, { seed: 3 }, { seed: 4 },
    { seed: 5 }, { seed: 6 }, { seed: 7 }, { seed: 8 },
    { seed: 9 }, { seed: 10 }, { seed: 11 }, { seed: 12 },
    { seed: 13 }, { seed: 14 }, { seed: 15 }, { seed: 16 },
  ]);
  return (
    <host onTick={() => { setTick(tick + 1); }}>
      <List of={groups}>{(g) => <Level1 seed={g.seed} tick={tick} />}</List>
    </host>
  );
}
`;

// Scenario C: 2-level Starfleet-like (24 Ships x 100 Sparks = 2,400 rows) reading Root Context (tick, dt)
const twoLevelRootCtxSrc = `
import { createContext, useContext, useState, useMemo, useEffect, useList, List, type Reactive } from "levia-js";

const RootCtx = createContext<{ tick: Reactive<number>; dt: Reactive<number> }>();
const sink = { sum: 0 };

function Spark() {
  const { tick, dt } = useContext(RootCtx);
  const [x, setX] = useState<number>(0);
  const [vx, setVx] = useState<number>(1.5);
  useEffect(() => {
    if (tick > 0) {
      const nvx = vx * 0.965;
      setVx(nvx);
      setX(x + nvx * dt);
    }
  }, [tick]);
  const out = useMemo<number>(() => x + vx);
  useEffect(() => {
    sink.sum = out;
  }, [out]);
  return <host />;
}

function Ship() {
  const { tick, dt } = useContext(RootCtx);
  const [sx, setSx] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setSx(sx + dt);
  }, [tick]);
  const sparks = useList<{ k: number }>(Array.from({ length: 100 }, (_, k) => ({ k })));
  return <List of={sparks}>{(_it) => <Spark />}</List>;
}

export function App() {
  const [tick, setTick] = useState<number>(0);
  const [dt, setDt] = useState<number>(1);
  const ships = useList<{ k: number }>(Array.from({ length: 24 }, (_, k) => ({ k })));
  return (
    <host onTick={() => { setTick(tick + 1); }}>
      <RootCtx.Provider tick={tick} dt={dt}>
        <List of={ships}>{(_it) => <Ship />}</List>
      </RootCtx.Provider>
    </host>
  );
}
`;

console.log("=== Levia Cross-Table Addressing Benchmark ===");

bench(
  "A: 5-level tree (7,776 leaves) Root Ctx + Parent",
  () => {
    const { code } = compile(deepRootContextSrc, "DeepRootCtx.tsx");
    const mod = loadCompiled(code);
    const host = mod.App();
    runtime.flush();
    return {
      host,
      cleanup: () => {
        mod.App_unmount(0);
        runtime.flush();
      },
    };
  },
  (ctx) => {
    ctx.host.props.onTick();
    runtime.flush();
  },
);

bench(
  "B: 4-level tree (8,192 leaves) Non-Root Ancestor",
  () => {
    const { code } = compile(nonRootAncestorSrc, "NonRootAnc.tsx");
    const mod = loadCompiled(code);
    const host = mod.App();
    runtime.flush();
    return {
      host,
      cleanup: () => {
        mod.App_unmount(0);
        runtime.flush();
      },
    };
  },
  (ctx) => {
    ctx.host.props.onTick();
    runtime.flush();
  },
);

bench(
  "C: 2-level fleet (24x100=2,400) Root Ctx",
  () => {
    const { code } = compile(twoLevelRootCtxSrc, "TwoLevelCtx.tsx");
    const mod = loadCompiled(code);
    const host = mod.App();
    runtime.flush();
    return {
      host,
      cleanup: () => {
        mod.App_unmount(0);
        runtime.flush();
      },
    };
  },
  (ctx) => {
    ctx.host.props.onTick();
    runtime.flush();
  },
);
