import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { loadSource } from "./compiled-module.ts";

describe("Levia 4-Phase Scheduler & Single-Component New Semantics", () => {
  it("Design 2.3.1: Effect staging setY(10) leaves current round Host at y=9 and shows 10 on next round", () => {
    const logs: Array<[string, number]> = [];
    const mod = loadSource(`
      import { useState, useEffect, type i32 } from "levia-js";

      export function Demo(props: { log: (k: string, v: number) => void }) {
        const [x, setX] = useState<i32>(0);
        const [y, setY] = useState<i32>(9);

        useEffect(() => {
          if (x > 0) {
            props.log("before", y);
            const nextY = y + 1;
            setY(nextY);
            props.log("next", nextY);
            props.log("after", y);
          }
        }, [x]);

        return <host y={y} onBump={() => { setX(x + 1); }} />;
      }
    `);

    const host = mod.Demo({
      log: (k: string, v: number) => logs.push([k, v]),
    });

    // Mount completes synchronously with initial values
    expect(host.props.y).toBe(9);
    expect(logs).toEqual([]);

    // Pass 1: event commits x: 0 -> 1, Effect stages setY(10)
    host.props.onBump();
    runtime.flushPass();

    expect(logs).toEqual([
      ["before", 9],
      ["next", 10],
      ["after", 9],
    ]);
    // Pass 1 defers commit until convergence; Host still at y = 9
    expect(host.props.y).toBe(9);
    expect(mod.Demo_Table.cols.y[0]).toBe(9);
    expect(mod.Demo_Table.cols.y__next[0]).toBe(10);

    // Pass 2: swapAtomics commits y: 9 -> 10, converges & updates Host to 10; Effect (subscribing x) does NOT re-run
    runtime.flushPass();
    expect(host.props.y).toBe(10);
    expect(logs).toHaveLength(3);
  });

  it("Design 4.3: Memos before and after an Effect see the exact same committed a in round N, both recompute in round N+1", () => {
    const mod = loadSource(`
      import { useState, useMemo, useEffect, type i32 } from "levia-js";

      export function Consistent() {
        const [a, setA] = useState<i32>(0);
        const [tick, setTick] = useState<i32>(0);
        const before = useMemo<i32>(() => a * 2);

        useEffect(() => {
          if (tick > 0) setA(10);
        }, [tick]);

        const after = useMemo<i32>(() => a * 3);

        return <host a={a} before={before} after={after} onTick={() => { setTick(tick + 1); }} />;
      }
    `);

    const host = mod.Consistent();
    expect(host.props.a).toBe(0);
    expect(host.props.before).toBe(0);
    expect(host.props.after).toBe(0);

    // Pass 1: tick commits 0 -> 1, Effect stages setA(10 (neither Memo sees 10 yet))
    host.props.onTick();
    runtime.flushPass();
    expect(host.props.a).toBe(0);
    expect(host.props.before).toBe(0);
    expect(host.props.after).toBe(0);

    // Pass 2: a commits 0 -> 10, both before and after recompute and commit
    runtime.flushPass();
    expect(host.props.a).toBe(10);
    expect(host.props.before).toBe(20);
    expect(host.props.after).toBe(30);
  });

  it("Design 4.4: Mount Effect staging setX(1) commits Host 0 on mount and 1 on next round without double update", () => {
    const effectRuns: number[] = [];
    const mod = loadSource(`
      import { useState, useEffect, type i32 } from "levia-js";

      export function Child(props: { onRun: (v: number) => void }) {
        const [x, setX] = useState<i32>(0);

        useEffect(() => {
          props.onRun(x);
          if (x === 0) setX(1);
        }, [x]);

        return <host value={x} />;
      }
    `);

    const host = mod.Child({ onRun: (v: number) => effectRuns.push(v) });
    // Mount ran init once, staged setX(1, Host is 0)
    expect(effectRuns).toEqual([0]);
    expect(host.props.value).toBe(0);

    // Round N+1: x commits 0 -> 1, Effect runs once with 1, Host becomes 1
    runtime.flush();
    expect(effectRuns).toEqual([0, 1]);
    expect(host.props.value).toBe(1);

    // Extra flush with no pending writes does nothing
    runtime.flush();
    expect(effectRuns).toEqual([0, 1]);
  });

  it("Design 4.1: init interleaves plain statements, atomics, memos, and effects in source order", () => {
    const trace: number[] = [];
    const mod = loadSource(`
      import { useState, useMemo, useEffect, type i32 } from "levia-js";

      export function Counter(props: { start: number; log: (n: number) => void }) {
        const [x, setX] = useState<i32>(props.start);
        const doubled = useMemo<i32>(() => x * 2);
        const [plusOne, setPlusOne] = useState<i32>(doubled + 1);

        useEffect(() => props.log(doubled), [doubled]);
        props.log(plusOne);

        return <host value={doubled} />;
      }
    `);

    const host = mod.Counter({ start: 3, log: (n: number) => trace.push(n) });
    expect(trace).toEqual([6, 7]);
    expect(host.props.value).toBe(6);
  });

  it("Design 2.3 & 3.2: no-op staging (0 -> 1 -> 0) and non-mutated rounds do not re-trigger Hooks", () => {
    let runs = 0;
    const mod = loadSource(`
      import { useState, useEffect, type i32 } from "levia-js";

      export function NoOp(props: { onRun: () => void }) {
        const [a, setA] = useState<i32>(0);
        const [b, setB] = useState<i32>(0);

        useEffect(() => {
          props.onRun();
        }, [a]);

        return (
          <host
            a={a}
            b={b}
            onBounce={() => { setA(1); setA(0); }}
            onTouchB={() => { setB(b + 1); }}
            onSetA={(v: number) => { setA(v); }}
          />
        );
      }
    `);

    const host = mod.NoOp({ onRun: () => { runs++; } });
    expect(runs).toBe(1); // mount

    // 0 -> 1 -> 0 before flush: Object.is(0, 0) => no trigger
    host.props.onBounce();
    runtime.flush();
    expect(runs).toBe(1);

    // Change a to 5 => triggers once
    host.props.onSetA(5);
    runtime.flush();
    expect(runs).toBe(2);

    // Touch unrelated b => a's prev was advanced, so a's Effect must NOT re-trigger
    host.props.onTouchB();
    runtime.flush();
    expect(runs).toBe(2);
  });

  it("Design 3.1: allocates prev column only for subscribed states", () => {
    const mod = loadSource(`
      import { useState, useMemo, type i32 } from "levia-js";

      export function Columns() {
        const [used, setUsed] = useState<i32>(1);
        const [unused, setUnused] = useState<i32>(2);
        const derived = useMemo<i32>(() => used * 10);

        return <host v={derived} />;
      }
    `);

    expect(mod.Columns_Table.cols.used__prev).toBeDefined();
    expect(mod.Columns_Table.cols.derived__prev).toBeDefined();
    expect(mod.Columns_Table.cols.unused__prev).toBeUndefined();
  });

  it("Design 7.1: setX(fn) accumulates multiple writes in the same round", () => {
    const mod = loadSource(`
      import { useState, type i32 } from "levia-js";

      export function Acc() {
        const [x, setX] = useState<i32>(0);
        return (
          <host
            x={x}
            onInc={() => { setX((p) => p + 1); }}
            onDouble={() => { setX((p) => p * 2); }}
          />
        );
      }
    `);

    const host = mod.Acc();
    expect(host.props.x).toBe(0);

    host.props.onInc();
    host.props.onDouble();
    host.props.onInc();
    host.props.onDouble();
    // Same round before flush: still 0
    expect(host.props.x).toBe(0);

    runtime.flush();
    // ((0 + 1) * 2 + 1) * 2 = 6
    expect(host.props.x).toBe(6);
  });
});
