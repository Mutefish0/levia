import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { load, loadSource } from "./compiled-module.ts";

describe("Levia Compiler & Runtime Contracts (TSX)", () => {
  it("coerces i64/u64 BigInt values and supports BigInt staging", () => {
    const mod = load(`
      const [big, setBig] = useState<i64>(0n);
      return <host big={big} onAdd={() => { setBig(big + 1n); }} />;
    `);

    const host = mod.Box();
    expect(host.props.big).toBe(0n);
    host.props.onAdd();
    runtime.flush();
    expect(host.props.big).toBe(1n);
  });

  it("keeps ordinary let bindings mutable across hook invocations", () => {
    const mod = load(`
      const [tick, setTick] = useState<i32>(0);
      let hits = 0;
      useEffect(() => {
        if (tick > 0) hits += 1;
        props.report(hits);
      }, [tick]);
      return <host onTick={() => { setTick(tick + 1); }} />;
    `);

    const seen: number[] = [];
    const host = mod.Box({ report: (n: number) => seen.push(n) });
    expect(seen).toEqual([0]);

    host.props.onTick();
    runtime.flush();
    expect(seen).toEqual([0, 1]);

    host.props.onTick();
    runtime.flush();
    expect(seen).toEqual([0, 1, 2]);
  });

  it("does not let an early return inside useEffect skip later hooks or entities", () => {
    const logs: string[] = [];
    const mod = loadSource(`
      import { useState, useEffect, type i32 } from "levia-js";

      export function Multi(props: { tag: string; log: (s: string) => void }) {
        const [tick, setTick] = useState<i32>(0);
        useEffect(() => {
          if (tick === 1) return;
          props.log(props.tag + ":" + tick);
        }, [tick]);
        return <host onTick={() => { setTick(tick + 1); }} />;
      }
    `);

    const a = mod.Multi({ tag: "A", log: (s: string) => logs.push(s) });
    const b = mod.Multi({ tag: "B", log: (s: string) => logs.push(s) });
    expect(logs).toEqual(["A:0", "B:0"]);

    // Entity A hits early return (tick === 1), entity B advances to tick === 2
    a.props.onTick();
    b.props.onTick();
    runtime.flush();
    expect(logs).toEqual(["A:0", "B:0"]);

    b.props.onTick();
    runtime.flush();
    expect(logs).toEqual(["A:0", "B:0", "B:2"]);
  });

  it("preserves module-level constants and helper functions", () => {
    const mod = loadSource(`
      import { useState, useMemo, type i32 } from "levia-js";

      const FACTOR = 3;
      function scale(n: number) { return n * FACTOR; }

      export function Scaled() {
        const [x, setX] = useState<i32>(4);
        const y = useMemo<i32>(() => scale(x));
        return <host y={y} onSet={(v: number) => { setX(v); }} />;
      }
    `);

    const host = mod.Scaled();
    expect(host.props.y).toBe(12);
    host.props.onSet(7);
    runtime.flush();
    expect(host.props.y).toBe(21);
  });

  it("guards compiled setters across archetype growth and reset()", () => {
    const mod = load(`
      const [x, setX] = useState<i32>(0);
      return <host x={x} onSet={(v: number) => { setX(v); }} />;
    `);

    const hosts: any[] = [];
    for (let i = 0; i < 70; i++) {
      hosts.push(mod.Box());
    }
    expect(mod.Box_Table.count).toBe(70);

    const staleSet = hosts[0].props.onSet as (v: number) => void;
    mod.Box_Table.reset();
    expect(mod.Box_Table.count).toBe(0);

    const fresh = mod.Box();
    staleSet(999);
    runtime.flush();
    expect(fresh.props.x).toBe(0);

    fresh.props.onSet(42);
    runtime.flush();
    expect(fresh.props.x).toBe(42);
  });

  it("schedules a follow-up microtask when an Effect writes during an automatic microtask flush", async () => {
    const seen: number[] = [];
    const mod = load(`
      const [x, setX] = useState<i32>(0);
      useEffect(() => {
        props.log(x);
        if (x === 1) setX(2);
      }, [x]);
      return <host x={x} onStart={() => { setX(1); }} />;
    `);

    const host = mod.Box({ log: (n: number) => seen.push(n) });
    expect(seen).toEqual([0]);

    host.props.onStart();
    await Promise.resolve();
    // First microtask committed state x=1 and staged setX(2 (not converged yet -> defers host commit))
    expect(seen).toEqual([0, 1]);
    expect(host.props.x).toBe(0);

    await Promise.resolve();
    // Follow-up microtask converged x=2 and committed host once
    expect(seen).toEqual([0, 1, 2]);
    expect(host.props.x).toBe(2);
  });
});
