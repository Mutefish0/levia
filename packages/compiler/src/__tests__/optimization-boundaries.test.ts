import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { loadSource } from "./compiled-module.ts";

describe("Levia Optimization Safety Net: Boundary & Invariant Tests", () => {
  describe("1. Cross-pass __prev sync & multi-dependency isolation", () => {
    it("does not re-trigger effectA when col A changed in Pass 1 and col B changes in Pass 2", () => {
      const logA: number[] = [];
      const logB: number[] = [];
      const logAB: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";

        export function MultiDep(props: {
          onA: (v: number) => void;
          onB: (v: number) => void;
          onAB: (s: string) => void;
        }) {
          const [a, setA] = useState<i32>(1);
          const [b, setB] = useState<i32>(10);

          useEffect(() => {
            props.onA(a);
          }, [a]);

          useEffect(() => {
            props.onB(b);
          }, [b]);

          useEffect(() => {
            props.onAB(a + ":" + b);
          }, [a, b]);

          return (
            <host
              onSetA={(v: number) => { setA(v); }}
              onSetB={(v: number) => { setB(v); }}
            />
          );
        }
      `);

      const host = mod.MultiDep({
        onA: (v: number) => logA.push(v),
        onB: (v: number) => logB.push(v),
        onAB: (s: string) => logAB.push(s),
      });

      expect(logA).toEqual([1]);
      expect(logB).toEqual([10]);
      expect(logAB).toEqual(["1:10"]);

      // Pass 1: only a changes
      host.props.onSetA(2);
      runtime.flush();
      expect(logA).toEqual([1, 2]);
      expect(logB).toEqual([10]);
      expect(logAB).toEqual(["1:10", "2:10"]);

      // Pass 2: only b changes — a__prev MUST have synced so effectA does NOT re-run
      host.props.onSetB(20);
      runtime.flush();
      expect(logA).toEqual([1, 2]);
      expect(logB).toEqual([10, 20]);
      expect(logAB).toEqual(["1:10", "2:10", "2:20"]);

      // Pass 3: no writes at all — nothing runs
      runtime.flush();
      expect(logA).toEqual([1, 2]);
      expect(logB).toEqual([10, 20]);
      expect(logAB).toEqual(["1:10", "2:10", "2:20"]);

      // Pass 4: only a changes again — effectB must NOT re-run
      host.props.onSetA(3);
      runtime.flush();
      expect(logA).toEqual([1, 2, 3]);
      expect(logB).toEqual([10, 20]);
      expect(logAB).toEqual(["1:10", "2:10", "2:20", "3:20"]);
    });

    it("preserves cross-table __prev sync during automatic 2-pass flush (parent tick -> child local write)", () => {
      const tickRuns: string[] = [];
      const modeRuns: string[] = [];
      const localRuns: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type RowInit = { tag: i32 };

        function Row(props: {
          tag: i32;
          tick: Reactive<i32>;
          mode: Reactive<i32>;
          onTickRun: (s: string) => void;
          onModeRun: (s: string) => void;
          onLocalRun: (s: string) => void;
        }) {
          const [local, setLocal] = useState<i32>(0);

          useEffect(() => {
            props.onTickRun(props.tag + ":" + props.tick + ":" + local);
            if (props.tick > 0) {
              setLocal(local + props.tag);
            }
          }, [props.tick]);

          useEffect(() => {
            props.onModeRun(props.tag + ":" + props.mode);
          }, [props.mode]);

          useEffect(() => {
            props.onLocalRun(props.tag + ":" + local);
          }, [local]);

          return <host tag={props.tag} local={local} />;
        }

        export function App(props: {
          onTickRun: (s: string) => void;
          onModeRun: (s: string) => void;
          onLocalRun: (s: string) => void;
        }) {
          const [tick, setTick] = useState<i32>(0);
          const [mode, setMode] = useState<i32>(1);
          const rows = useList<RowInit>([{ tag: 1 }, { tag: 2 }]);

          return (
            <>
              <host
                onStep={() => { setTick(tick + 1); }}
                onFlipMode={() => { setMode(mode + 1); }}
              />
              <List of={rows}>
                {(r) => (
                  <Row
                    tag={r.tag}
                    tick={tick}
                    mode={mode}
                    onTickRun={props.onTickRun}
                    onModeRun={props.onModeRun}
                    onLocalRun={props.onLocalRun}
                  />
                )}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onTickRun: (s: string) => tickRuns.push(s),
        onModeRun: (s: string) => modeRuns.push(s),
        onLocalRun: (s: string) => localRuns.push(s),
      });

      expect(tickRuns).toEqual(["1:0:0", "2:0:0"]);
      expect(modeRuns).toEqual(["1:1", "2:1"]);
      expect(localRuns).toEqual(["1:0", "2:0"]);

      // Pass 1: tick 0->1 runs tick effect (stages local.next), does NOT run mode or local yet
      host.props.onStep();
      runtime.flushPass();
      expect(tickRuns).toEqual(["1:0:0", "2:0:0", "1:1:0", "2:1:0"]);
      expect(modeRuns).toEqual(["1:1", "2:1"]);
      expect(localRuns).toEqual(["1:0", "2:0"]);

      // Pass 2: local commits -> local effect runs; tick effect MUST NOT re-run!
      runtime.flushPass();
      expect(tickRuns).toEqual(["1:0:0", "2:0:0", "1:1:0", "2:1:0"]);
      expect(modeRuns).toEqual(["1:1", "2:1"]);
      expect(localRuns).toEqual(["1:0", "2:0", "1:1", "2:2"]);

      // Pass 3: converged -> no effect runs
      runtime.flush();
      expect(tickRuns).toEqual(["1:0:0", "2:0:0", "1:1:0", "2:1:0"]);
      expect(modeRuns).toEqual(["1:1", "2:1"]);
      expect(localRuns).toEqual(["1:0", "2:0", "1:1", "2:2"]);

      // Next flush changes mode only: tick and local effects must NOT re-run
      host.props.onFlipMode();
      runtime.flush();
      expect(tickRuns).toEqual(["1:0:0", "2:0:0", "1:1:0", "2:1:0"]);
      expect(modeRuns).toEqual(["1:1", "2:1", "1:2", "2:2"]);
      expect(localRuns).toEqual(["1:0", "2:0", "1:1", "2:2"]);

      // Second step sees committed local (1 and 2) from Pass 2 of first step
      host.props.onStep();
      runtime.flush(); // Pass 1: tick 1->2
      runtime.flush(); // Pass 2: local commits (1->2, 2->4)
      expect(tickRuns).toEqual([
        "1:0:0",
        "2:0:0",
        "1:1:0",
        "2:1:0",
        "1:2:1",
        "2:2:2",
      ]);
      expect(localRuns).toEqual(["1:0", "2:0", "1:1", "2:2", "1:2", "2:4"]);
    });

    it("handles same-value writes, round-trip writes, and partial-row writes inside <List>", () => {
      const runs: string[] = [];
      const rowHosts: any[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type i32 } from "levia-js";

        type CellInit = { idx: i32 };

        function Cell(props: {
          idx: i32;
          onRun: (s: string) => void;
          onHost: (h: any) => void;
        }) {
          const [val, setVal] = useState<i32>(10);

          useEffect(() => {
            props.onRun(props.idx + "=" + val);
          }, [val]);

          return (
            <host
              idx={props.idx}
              onWrite={(n: number) => { setVal(n); }}
              onRoundTrip={() => {
                setVal(999);
                setVal(val);
              }}
            />
          );
        }

        export function Grid(props: { onRun: (s: string) => void; onHost: (h: any) => void }) {
          const cells = useList<CellInit>([{ idx: 0 }, { idx: 1 }, { idx: 2 }]);
          return (
            <>
              <host kind="grid" />
              <List of={cells}>
                {(c) => <Cell idx={c.idx} onRun={props.onRun} onHost={props.onHost} />}
              </List>
            </>
          );
        }
      `);

      const prevAdapter = runtime.setHostAdapter({
        createHost: (tag?: string) => {
          const h = { tag, props: {} as Record<string, any> };
          return h;
        },
        setHostProp: (h: any, k: string, v: unknown) => {
          h.props[k] = v;
          if (k === "idx" && !rowHosts.includes(h)) rowHosts.push(h);
        },
        removeHost: () => {},
      });

      try {
        mod.Grid({
          onRun: (s: string) => runs.push(s),
          onHost: () => {},
        });
        expect(runs).toEqual(["0=10", "1=10", "2=10"]);
        expect(rowHosts.length).toBe(3);

        // Same-value write on row 0: must NOT trigger
        rowHosts[0].props.onWrite(10);
        runtime.flush();
        expect(runs).toEqual(["0=10", "1=10", "2=10"]);

        // Round-trip write on row 1 (10 -> 999 -> 10): must NOT trigger
        rowHosts[1].props.onRoundTrip();
        runtime.flush();
        expect(runs).toEqual(["0=10", "1=10", "2=10"]);

        // Only row 2 actually changes: only row 2 triggers, rows 0 & 1 stay silent
        rowHosts[2].props.onWrite(42);
        runtime.flush();
        expect(runs).toEqual(["0=10", "1=10", "2=10", "2=42"]);

        // Follow-up write to row 0: row 2 must NOT re-trigger
        rowHosts[0].props.onWrite(7);
        runtime.flush();
        expect(runs).toEqual(["0=10", "1=10", "2=10", "2=42", "0=7"]);
      } finally {
        runtime.setHostAdapter(prevAdapter);
      }
    });
  });

  describe("2. Cross-table useMemo wakeup & nested multi-parent <List>", () => {
    it("wakes child <List> System in the same pass when parent useMemo changes and skips when memo result is unchanged", () => {
      const childRuns: string[] = [];

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type ItemInit = { name: i32 };

        function Child(props: { name: i32; bucket: Reactive<i32>; log: (s: string) => void }) {
          useEffect(() => {
            props.log(props.name + ":" + props.bucket);
          }, [props.bucket]);
          return <host name={props.name} bucket={props.bucket} />;
        }

        export function App(props: { log: (s: string) => void }) {
          const [raw, setRaw] = useState<i32>(1);
          const [unrelated, setUnrelated] = useState<i32>(0);
          const bucket = useMemo<i32>(() => (raw / 10) | 0);
          const items = useList<ItemInit>([{ name: 1 }, { name: 2 }]);

          return (
            <>
              <host
                onSetRaw={(n: number) => { setRaw(n); }}
                onBumpUnrelated={() => { setUnrelated(unrelated + 1); }}
              />
              <List of={items}>
                {(it) => <Child name={it.name} bucket={bucket} log={props.log} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({ log: (s: string) => childRuns.push(s) });
      expect(childRuns).toEqual(["1:0", "2:0"]);

      // raw 1 -> 5: bucket stays 0 -> child must NOT run
      host.props.onSetRaw(5);
      runtime.flush();
      expect(childRuns).toEqual(["1:0", "2:0"]);

      // raw 5 -> 12: bucket 0 -> 1 -> child MUST wake up in the SAME pass
      host.props.onSetRaw(12);
      runtime.flush();
      expect(childRuns).toEqual(["1:0", "2:0", "1:1", "2:1"]);

      // unrelated atomic changes: child must NOT run
      host.props.onBumpUnrelated();
      runtime.flush();
      expect(childRuns).toEqual(["1:0", "2:0", "1:1", "2:1"]);

      // raw 12 -> 25: bucket 1 -> 2 -> child runs again
      host.props.onSetRaw(25);
      runtime.flush();
      expect(childRuns).toEqual(["1:0", "2:0", "1:1", "2:1", "1:2", "2:2"]);
    });

    it("isolates updates in 3-level nested <List> (multi-parent count > 1)", () => {
      const leafLog: string[] = [];
      const groupHosts: Record<number, any> = {};
      const leafHosts: Record<string, any> = {};

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type GroupInit = { gid: i32 };
        type LeafInit = { lid: i32 };

        function Leaf(props: {
          gid: i32;
          lid: i32;
          scaled: Reactive<i32>;
          globalTick: Reactive<i32>;
          log: (s: string) => void;
        }) {
          const [own, setOwn] = useState<i32>(0);

          useEffect(() => {
            props.log("L" + props.gid + props.lid + ":s=" + props.scaled + ":g=" + props.globalTick + ":o=" + own);
          }, [props.scaled, props.globalTick, own]);

          return (
            <host
              kind="leaf"
              keyTag={props.gid + "-" + props.lid}
              onBumpOwn={() => { setOwn(own + 1); }}
            />
          );
        }

        function Group(props: { gid: i32; globalTick: Reactive<i32>; log: (s: string) => void }) {
          const [factor, setFactor] = useState<i32>(1);
          const scaled = useMemo<i32>(() => factor * 10);
          const leaves = useList<LeafInit>([{ lid: 1 }, { lid: 2 }]);

          return (
            <>
              <host
                kind="group"
                gid={props.gid}
                onIncFactor={() => { setFactor(factor + 1); }}
              />
              <List of={leaves}>
                {(lf) => (
                  <Leaf
                    gid={props.gid}
                    lid={lf.lid}
                    scaled={scaled}
                    globalTick={props.globalTick}
                    log={props.log}
                  />
                )}
              </List>
            </>
          );
        }

        export function App(props: { log: (s: string) => void }) {
          const [globalTick, setGlobalTick] = useState<i32>(0);
          const groups = useList<GroupInit>([{ gid: 1 }, { gid: 2 }]);

          return (
            <>
              <host kind="app" onTick={() => { setGlobalTick(globalTick + 1); }} />
              <List of={groups}>
                {(g) => <Group gid={g.gid} globalTick={globalTick} log={props.log} />}
              </List>
            </>
          );
        }
      `);

      const prevAdapter = runtime.setHostAdapter({
        createHost: () => ({ props: {} as Record<string, any> }),
        setHostProp: (h: any, k: string, v: unknown) => {
          h.props[k] = v;
          if (h.props.kind === "group" && k === "gid") {
            groupHosts[v as number] = h;
          }
          if (h.props.kind === "leaf" && k === "keyTag") {
            leafHosts[v as string] = h;
          }
        },
        removeHost: () => {},
      });

      try {
        const appHost = mod.App({ log: (s: string) => leafLog.push(s) });
        expect(leafLog).toEqual([
          "L11:s=10:g=0:o=0",
          "L12:s=10:g=0:o=0",
          "L21:s=10:g=0:o=0",
          "L22:s=10:g=0:o=0",
        ]);
        leafLog.length = 0;

        // Only Group 2's factor changes -> ONLY Group 2's leaves run
        groupHosts[2].props.onIncFactor();
        runtime.flush();
        expect(leafLog).toEqual(["L21:s=20:g=0:o=0", "L22:s=20:g=0:o=0"]);
        leafLog.length = 0;

        // Only Leaf 1-2's own state changes -> ONLY Leaf 1-2 runs
        leafHosts["1-2"].props.onBumpOwn();
        runtime.flush();
        expect(leafLog).toEqual(["L12:s=10:g=0:o=1"]);
        leafLog.length = 0;

        // Global tick changes -> all 4 leaves run with their respective state
        appHost.props.onTick();
        runtime.flush();
        expect(leafLog).toEqual([
          "L11:s=10:g=1:o=0",
          "L12:s=10:g=1:o=1",
          "L21:s=20:g=1:o=0",
          "L22:s=20:g=1:o=0",
        ]);
      } finally {
        runtime.setHostAdapter(prevAdapter);
      }
    });
  });

  describe("3. hasLifecycle steady-state <-> dynamic transition boundaries", () => {
    it("transitions cleanly across steady-state -> add -> steady-state -> swap-remove -> concurrent update+add+remove", () => {
      const initLog: number[] = [];
      const effectLog: string[] = [];
      const cleanupLog: number[] = [];
      const itemIds: Record<number, number> = {};

      const mod = loadSource(`
        import { useState, useEffect, useList, useResource, List, type Reactive, type i32 } from "levia-js";

        type ItemInit = { code: i32 };

        function Item(props: {
          code: i32;
          tick: Reactive<i32>;
          onInit: (code: number, id: number) => void;
          onEff: (s: string) => void;
          onClean: (code: number) => void;
        }) {
          const [local, setLocal] = useState<i32>(props.code * 10);

          useResource(
            () => {
              props.onInit(props.code, props.id);
            },
            () => {
              props.onClean(props.code);
            },
          );

          useEffect(() => {
            props.onEff(props.code + ":t=" + props.tick + ":l=" + local);
          }, [props.tick, local]);

          return <host code={props.code} />;
        }

        export function App(props: {
          onInit: (code: number, id: number) => void;
          onEff: (s: string) => void;
          onClean: (code: number) => void;
        }) {
          const [tick, setTick] = useState<i32>(0);
          const items = useList<ItemInit>([{ code: 1 }, { code: 2 }, { code: 3 }]);

          return (
            <>
              <host
                onTick={() => { setTick(tick + 1); }}
                onAdd={(code: number) => { items.add({ code }); }}
                onRemove={(id: number) => { items.remove(id); }}
                onClear={() => { items.clear(); }}
              />
              <List of={items}>
                {(it) => (
                  <Item
                    id={it.id}
                    code={it.code}
                    tick={tick}
                    onInit={props.onInit}
                    onEff={props.onEff}
                    onClean={props.onClean}
                  />
                )}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onInit: (code: number, id: number) => {
          initLog.push(code);
          itemIds[code] = id;
        },
        onEff: (s: string) => effectLog.push(s),
        onClean: (code: number) => cleanupLog.push(code),
      });

      expect(initLog).toEqual([1, 2, 3]);
      expect(effectLog).toEqual(["1:t=0:l=10", "2:t=0:l=20", "3:t=0:l=30"]);

      // Phase A: Pure steady-state updates (hasLifecycle = false)
      effectLog.length = 0;
      host.props.onTick();
      runtime.flush();
      expect(initLog).toEqual([1, 2, 3]); // No re-init!
      expect(effectLog).toEqual(["1:t=1:l=10", "2:t=1:l=20", "3:t=1:l=30"]);

      // Phase B: Dynamic add (hasLifecycle = true) without tick change
      effectLog.length = 0;
      host.props.onAdd(4);
      runtime.flush();
      expect(initLog).toEqual([1, 2, 3, 4]);
      // Only newly mounted item 4 runs initial effect; existing items 1,2,3 do NOT re-run
      expect(effectLog).toEqual(["4:t=1:l=40"]);

      // Phase C: Back to steady-state (hasLifecycle = false) — all 4 items respond
      effectLog.length = 0;
      host.props.onTick();
      runtime.flush();
      expect(effectLog).toEqual([
        "1:t=2:l=10",
        "2:t=2:l=20",
        "3:t=2:l=30",
        "4:t=2:l=40",
      ]);

      // Phase D: Remove middle item (code 2) -> swap-remove moves tail item 4 into row 1
      effectLog.length = 0;
      host.props.onRemove(itemIds[2]);
      runtime.flush();
      expect(cleanupLog).toEqual([2]);
      expect(effectLog).toEqual([]);

      // Phase E: Steady-state update after swap-remove -> swapped item 4 & remaining items work accurately
      effectLog.length = 0;
      host.props.onTick();
      runtime.flush();
      expect(effectLog.slice().sort()).toEqual([
        "1:t=3:l=10",
        "3:t=3:l=30",
        "4:t=3:l=40",
      ]);

      // Phase F: Concurrent tick update + remove item 1 + add item 5 in the SAME batch
      effectLog.length = 0;
      host.props.onTick();
      host.props.onRemove(itemIds[1]);
      host.props.onAdd(5);
      runtime.flush();
      expect(cleanupLog).toEqual([2, 1]);
      expect(initLog).toEqual([1, 2, 3, 4, 5]);
      // Item 1 skipped hooks; items 3,4 updated to t=4; new item 5 initialized with t=4
      expect(effectLog.slice().sort()).toEqual([
        "3:t=4:l=30",
        "4:t=4:l=40",
        "5:t=4:l=50",
      ]);

      // Phase G: Clear list to 0, run steady-state ticks on empty table, then add item 6
      effectLog.length = 0;
      host.props.onClear();
      runtime.flush();
      expect(cleanupLog.slice().sort()).toEqual([1, 2, 3, 4, 5]);

      host.props.onTick();
      runtime.flush();
      host.props.onTick();
      runtime.flush();
      expect(effectLog).toEqual([]);

      host.props.onAdd(6);
      runtime.flush();
      expect(effectLog).toEqual(["6:t=6:l=60"]);
    });

    it("handles <If> branch entering/exiting across steady-state updates", () => {
      const events: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useResource, If, type Reactive, type bool, type i32 } from "levia-js";

        function Inner(props: { count: Reactive<i32>; log: (s: string) => void }) {
          useEffect(() => {
            props.log("eff:" + props.count);
          }, [props.count]);
          useResource(
            () => {},
            () => {
              props.log("clean:" + props.count);
            },
          );
          return <host value={props.count} />;
        }

        export function App(props: { log: (s: string) => void }) {
          const [show, setShow] = useState<bool>(false);
          const [count, setCount] = useState<i32>(0);

          return (
            <>
              <host
                onToggle={() => { setShow(!show); }}
                onInc={() => { setCount(count + 1); }}
              />
              <If when={show}>
                <Inner count={count} log={props.log} />
              </If>
            </>
          );
        }
      `);

      const host = mod.App({ log: (s: string) => events.push(s) });
      expect(events).toEqual([]);

      // Steady-state count updates while branch is false: must stay silent
      host.props.onInc();
      runtime.flush();
      host.props.onInc();
      runtime.flush();
      expect(events).toEqual([]);

      // Enter branch: mounts with current count=2
      host.props.onToggle();
      runtime.flush();
      expect(events).toEqual(["eff:2"]);

      // Steady-state update while mounted
      host.props.onInc();
      runtime.flush();
      expect(events).toEqual(["eff:2", "eff:3"]);

      // Exit branch
      host.props.onToggle();
      runtime.flush();
      expect(events).toEqual(["eff:2", "eff:3", "clean:3"]);

      // Update while unmounted
      host.props.onInc();
      runtime.flush();
      expect(events).toEqual(["eff:2", "eff:3", "clean:3"]);

      // Re-enter branch: mounts fresh with count=4
      host.props.onToggle();
      runtime.flush();
      expect(events).toEqual(["eff:2", "eff:3", "clean:3", "eff:4"]);
    });
  });

  describe("4. Float Object.is vs Integer/Bool/Ref diff semantics", () => {
    it("preserves Object.is semantics on f32 and f64: NaN->NaN skips, +0<->-0 triggers", () => {
      const f32Log: string[] = [];
      const f64Log: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type f32, type f64 } from "levia-js";

        export function Floats(props: {
          onF32: (s: string) => void;
          onF64: (s: string) => void;
        }) {
          const [a, setA] = useState<f32>(0);
          const [b, setB] = useState<f64>(0);

          useEffect(() => {
            props.onF32(Number.isNaN(a) ? "NaN" : Object.is(a, -0) ? "-0" : String(a));
          }, [a]);

          useEffect(() => {
            props.onF64(Number.isNaN(b) ? "NaN" : Object.is(b, -0) ? "-0" : String(b));
          }, [b]);

          return (
            <host
              onSetA={(v: number) => { setA(v); }}
              onSetB={(v: number) => { setB(v); }}
            />
          );
        }
      `);

      const host = mod.Floats({
        onF32: (s: string) => f32Log.push(s),
        onF64: (s: string) => f64Log.push(s),
      });

      expect(f32Log).toEqual(["0"]);
      expect(f64Log).toEqual(["0"]);

      // +0 -> -0 MUST trigger on both f32 and f64
      host.props.onSetA(-0);
      host.props.onSetB(-0);
      runtime.flush();
      expect(f32Log).toEqual(["0", "-0"]);
      expect(f64Log).toEqual(["0", "-0"]);

      // -0 -> -0 MUST NOT trigger
      host.props.onSetA(-0);
      host.props.onSetB(-0);
      runtime.flush();
      expect(f32Log).toEqual(["0", "-0"]);
      expect(f64Log).toEqual(["0", "-0"]);

      // -0 -> NaN triggers once
      host.props.onSetA(Number.NaN);
      host.props.onSetB(Number.NaN);
      runtime.flush();
      expect(f32Log).toEqual(["0", "-0", "NaN"]);
      expect(f64Log).toEqual(["0", "-0", "NaN"]);

      // NaN -> NaN MUST NOT trigger (critical: !== would falsely return true!)
      host.props.onSetA(Number.NaN);
      host.props.onSetB(Number.NaN);
      runtime.flush();
      expect(f32Log).toEqual(["0", "-0", "NaN"]);
      expect(f64Log).toEqual(["0", "-0", "NaN"]);

      // NaN -> 0 triggers
      host.props.onSetA(0);
      host.props.onSetB(0);
      runtime.flush();
      expect(f32Log).toEqual(["0", "-0", "NaN", "0"]);
      expect(f64Log).toEqual(["0", "-0", "NaN", "0"]);
    });

    it("handles all integer and bool atomic types (i8, u8, i32, u32, i64, u64, bool)", () => {
      const logI8: number[] = [];
      const logU8: number[] = [];
      const logI32: number[] = [];
      const logU32: number[] = [];
      const logI64: bigint[] = [];
      const logU64: bigint[] = [];
      const logBool: boolean[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i8, type u8, type i32, type u32, type i64, type u64, type bool } from "levia-js";

        export function Primitives(props: {
          onI8: (v: number) => void;
          onU8: (v: number) => void;
          onI32: (v: number) => void;
          onU32: (v: number) => void;
          onI64: (v: bigint) => void;
          onU64: (v: bigint) => void;
          onBool: (v: boolean) => void;
        }) {
          const [vI8, setVI8] = useState<i8>(0);
          const [vU8, setVU8] = useState<u8>(0);
          const [vI32, setVI32] = useState<i32>(0);
          const [vU32, setVU32] = useState<u32>(0);
          const [vI64, setVI64] = useState<i64>(0n);
          const [vU64, setVU64] = useState<u64>(0n);
          const [flag, setFlag] = useState<bool>(false);

          useEffect(() => { props.onI8(vI8); }, [vI8]);
          useEffect(() => { props.onU8(vU8); }, [vU8]);
          useEffect(() => { props.onI32(vI32); }, [vI32]);
          useEffect(() => { props.onU32(vU32); }, [vU32]);
          useEffect(() => { props.onI64(vI64); }, [vI64]);
          useEffect(() => { props.onU64(vU64); }, [vU64]);
          useEffect(() => { props.onBool(flag); }, [flag]);

          return (
            <host
              onSetI8={(v: number) => { setVI8(v); }}
              onSetU8={(v: number) => { setVU8(v); }}
              onSetI32={(v: number) => { setVI32(v); }}
              onSetU32={(v: number) => { setVU32(v); }}
              onSetI64={(v: bigint) => { setVI64(v); }}
              onSetU64={(v: bigint) => { setVU64(v); }}
              onSetFlag={(v: boolean) => { setFlag(v); }}
            />
          );
        }
      `);

      const host = mod.Primitives({
        onI8: (v: number) => logI8.push(v),
        onU8: (v: number) => logU8.push(v),
        onI32: (v: number) => logI32.push(v),
        onU32: (v: number) => logU32.push(v),
        onI64: (v: bigint) => logI64.push(v),
        onU64: (v: bigint) => logU64.push(v),
        onBool: (v: boolean) => logBool.push(v),
      });

      expect(logI8).toEqual([0]);
      expect(logU8).toEqual([0]);
      expect(logI32).toEqual([0]);
      expect(logU32).toEqual([0]);
      expect(logI64).toEqual([0n]);
      expect(logU64).toEqual([0n]);
      expect(logBool).toEqual([false]);

      // i8 extremes
      host.props.onSetI8(-128);
      runtime.flush();
      host.props.onSetI8(127);
      runtime.flush();
      host.props.onSetI8(127); // same -> skip
      runtime.flush();
      expect(logI8).toEqual([0, -128, 127]);

      // u8 extremes
      host.props.onSetU8(255);
      runtime.flush();
      host.props.onSetU8(255); // same -> skip
      runtime.flush();
      host.props.onSetU8(0);
      runtime.flush();
      expect(logU8).toEqual([0, 255, 0]);

      // i32 extremes
      host.props.onSetI32(2147483647);
      runtime.flush();
      host.props.onSetI32(-2147483648);
      runtime.flush();
      host.props.onSetI32(-2147483648); // same -> skip
      runtime.flush();
      expect(logI32).toEqual([0, 2147483647, -2147483648]);

      // u32 extremes
      host.props.onSetU32(4294967295);
      runtime.flush();
      host.props.onSetU32(4294967295); // same -> skip
      runtime.flush();
      expect(logU32).toEqual([0, 4294967295]);

      // i64 & u64 BigInt extremes
      host.props.onSetI64(-9223372036854775808n);
      host.props.onSetU64(18446744073709551615n);
      runtime.flush();
      host.props.onSetI64(-9223372036854775808n); // same -> skip
      host.props.onSetU64(18446744073709551615n); // same -> skip
      runtime.flush();
      expect(logI64).toEqual([0n, -9223372036854775808n]);
      expect(logU64).toEqual([0n, 18446744073709551615n]);

      // bool toggles
      host.props.onSetFlag(true);
      runtime.flush();
      host.props.onSetFlag(true); // same -> skip
      runtime.flush();
      host.props.onSetFlag(false);
      runtime.flush();
      expect(logBool).toEqual([false, true, false]);
    });
  });

  describe("5. > 31 reactive columns in a single table (32-bit bitmask overflow boundary)", () => {
    it("accurately tracks and isolates columns at indices 0, 30, 31, 32, and 34, including cross-table <List> wakeup", () => {
      const COUNT = 35;
      const decls = Array.from(
        { length: COUNT },
        (_, i) => `const [c${i}, setC${i}] = useState<i32>(${i});`,
      ).join("\n");

      const effects = [0, 30, 31, 32, 34]
        .map(
          (i) => `useEffect(() => { props.log("p${i}:" + c${i}); }, [c${i}]);`,
        )
        .join("\n");

      const setters = [0, 30, 31, 32, 33, 34]
        .map((i) => `onSet${i}={(v: number) => { setC${i}(v); }}`)
        .join("\n");

      const source = `
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type RowInit = { k: i32 };

        function Watcher(props: { k: i32; c33: Reactive<i32>; m36: Reactive<i32>; log: (s: string) => void }) {
          useEffect(() => {
            props.log("w" + props.k + ":c33=" + props.c33 + ":m36=" + props.m36);
          }, [props.c33, props.m36]);
          return <host k={props.k} />;
        }

        export function WideTable(props: { log: (s: string) => void }) {
          ${decls}
          const m35 = useMemo<i32>(() => c0 + c31);
          const m36 = useMemo<i32>(() => c34 * 2);
          const rows = useList<RowInit>([{ k: 1 }]);

          ${effects}
          useEffect(() => {
            props.log("m35:" + m35);
          }, [m35]);

          return (
            <>
              <host ${setters} />
              <List of={rows}>
                {(r) => <Watcher k={r.k} c33={c33} m36={m36} log={props.log} />}
              </List>
            </>
          );
        }
      `;

      const logs: string[] = [];
      const mod = loadSource(source);
      const host = mod.WideTable({ log: (s: string) => logs.push(s) });

      expect(logs).toEqual([
        "p0:0",
        "p30:30",
        "p31:31",
        "p32:32",
        "p34:34",
        "m35:31",
        "w1:c33=33:m36=68",
      ]);
      logs.length = 0;

      // Update col 32 (would collide with col 0 if 1 << 32 wrapped!)
      host.props.onSet32(320);
      runtime.flush();
      expect(logs).toEqual(["p32:320"]);
      logs.length = 0;

      // Update col 31 (sign bit 1 << 31 in signed 32-bit int!)
      host.props.onSet31(310);
      runtime.flush();
      expect(logs).toEqual(["p31:310", "m35:310"]);
      logs.length = 0;

      // Update col 33 (watched by child <List> System across table boundary)
      host.props.onSet33(330);
      runtime.flush();
      expect(logs).toEqual(["w1:c33=330:m36=68"]);
      logs.length = 0;

      // Update col 34 -> updates p34 AND memo m36 -> wakes child <List> Watcher
      host.props.onSet34(100);
      runtime.flush();
      expect(logs).toEqual(["p34:100", "w1:c33=330:m36=200"]);
      logs.length = 0;

      // Update col 0 -> updates p0 AND m35, must NOT wake col 32 or child Watcher
      host.props.onSet0(5);
      runtime.flush();
      expect(logs).toEqual(["p0:5", "m35:315"]);
    });
  });

  describe("6. Multi-pass cascades & multi-instance root isolation", () => {
    it("executes 3-pass effect cascade in order and converges cleanly without extra passes", () => {
      const trace: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";

        export function Cascade(props: { log: (s: string) => void }) {
          const [a, setA] = useState<i32>(0);
          const [b, setB] = useState<i32>(0);
          const [c, setC] = useState<i32>(0);

          useEffect(() => {
            props.log("A:" + a);
            if (a > 0) setB(a * 10);
          }, [a]);

          useEffect(() => {
            props.log("B:" + b);
            if (b > 0) setC(b + 1);
          }, [b]);

          useEffect(() => {
            props.log("C:" + c);
          }, [c]);

          return <host onTrigger={(n: number) => { setA(n); }} />;
        }
      `);

      const host = mod.Cascade({ log: (s: string) => trace.push(s) });
      expect(trace).toEqual(["A:0", "B:0", "C:0"]);
      trace.length = 0;

      // Explicit single-pass stepping: Pass 1 -> Pass 2 -> Pass 3 -> Converged
      host.props.onTrigger(3);
      runtime.flushPass();
      expect(trace).toEqual(["A:3"]);
      runtime.flushPass();
      expect(trace).toEqual(["A:3", "B:30"]);
      runtime.flushPass();
      expect(trace).toEqual(["A:3", "B:30", "C:31"]);
      trace.length = 0;

      // Extra flush does nothing (converged)
      runtime.flush();
      expect(trace).toEqual([]);
    });

    it("automatically drains multi-pass cascade via microtask scheduler and converges", async () => {
      const trace: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";

        export function AutoCascade(props: { log: (s: string) => void }) {
          const [a, setA] = useState<i32>(0);
          const [b, setB] = useState<i32>(0);
          const [c, setC] = useState<i32>(0);

          useEffect(() => {
            props.log("A:" + a);
            if (a > 0) setB(a * 2);
          }, [a]);

          useEffect(() => {
            props.log("B:" + b);
            if (b > 0) setC(b + 5);
          }, [b]);

          useEffect(() => {
            props.log("C:" + c);
          }, [c]);

          return <host onGo={(n: number) => { setA(n); }} />;
        }
      `);

      const host = mod.AutoCascade({ log: (s: string) => trace.push(s) });
      expect(trace).toEqual(["A:0", "B:0", "C:0"]);
      trace.length = 0;

      host.props.onGo(4);
      // Wait for microtask chain to finish completely
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(trace).toEqual(["A:4", "B:8", "C:13"]);
    });

    it("tracks .update(fn) writes identically to .next assignments across multiple chained updates", () => {
      const log: number[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";

        export function Updater(props: { log: (v: number) => void }) {
          const [count, setCount] = useState<i32>(1);
          const [untouched, setUntouched] = useState<i32>(100);

          useEffect(() => {
            props.log(count);
          }, [count]);

          useEffect(() => {
            props.log(untouched);
          }, [untouched]);

          return (
            <host
              onChainUpdate={() => {
                setCount((v) => v + 2);
                setCount((v) => v * 10);
              }}
              onNoopUpdate={() => {
                setCount((v) => v);
              }}
            />
          );
        }
      `);

      const host = mod.Updater({ log: (v: number) => log.push(v) });
      expect(log).toEqual([1, 100]);
      log.length = 0;

      // (1 + 2) * 10 = 30; untouched must not fire
      host.props.onChainUpdate();
      runtime.flush();
      expect(log).toEqual([30]);
      log.length = 0;

      // No-op .update((v) => v) must not fire
      host.props.onNoopUpdate();
      runtime.flush();
      expect(log).toEqual([]);
    });

    it("only commits changed host props and pairs beginCommit/endCommit cleanly", () => {
      const propWrites: string[] = [];
      let beginCount = 0;
      let endCount = 0;

      const prevAdapter = runtime.setHostAdapter({
        createHost: () => ({ props: {} as Record<string, unknown> }),
        setHostProp: (h, k, v) => {
          h.props[k] = v;
          if (k === "a" || k === "b") propWrites.push(`${k}=${v}`);
        },
        removeHost: () => {},
        beginCommit: () => {
          beginCount++;
        },
        endCommit: () => {
          endCount++;
        },
      });

      try {
        const mod = loadSource(`
          import { useState, type i32 } from "levia-js";

          export function PropDiff() {
            const [a, setA] = useState<i32>(1);
            const [b, setB] = useState<i32>(2);
            const [internal, setInternal] = useState<i32>(0);

            return (
              <host
                a={a}
                b={b}
                onSetA={(v: number) => { setA(v); }}
                onSetB={(v: number) => { setB(v); }}
                onBumpInternal={() => { setInternal(internal + 1); }}
              />
            );
          }
        `);

        const host = mod.PropDiff();
        expect(propWrites).toEqual(["a=1", "b=2"]);
        propWrites.length = 0;

        // Changing internal atomic only: ZERO host prop writes
        host.props.onBumpInternal();
        runtime.flush();
        expect(propWrites).toEqual([]);
        expect(beginCount).toBe(endCount);

        // Changing a only: ONLY "a" is written, NOT "b"
        host.props.onSetA(10);
        runtime.flush();
        expect(propWrites).toEqual(["a=10"]);
        expect(beginCount).toBe(endCount);

        // Same value write to a: ZERO host prop writes
        propWrites.length = 0;
        host.props.onSetA(10);
        runtime.flush();
        expect(propWrites).toEqual([]);
        expect(beginCount).toBe(endCount);

        // Changing b only: ONLY "b" is written, NOT "a"
        host.props.onSetB(20);
        runtime.flush();
        expect(propWrites).toEqual(["b=20"]);
        expect(beginCount).toBe(endCount);
      } finally {
        runtime.setHostAdapter(prevAdapter);
      }
    });

    it("handles <List> inside <If> across mount, steady-state updates, unmount cascade, and remount", () => {
      const log: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useList, useResource, If, List, type Reactive, type bool, type i32 } from "levia-js";

        type ItemInit = { tag: i32 };

        function Entry(props: { tag: i32; tick: Reactive<i32>; log: (s: string) => void }) {
          useEffect(() => {
            props.log("E" + props.tag + ":" + props.tick);
          }, [props.tick]);

          useResource(
            () => {},
            () => {
              props.log("C" + props.tag);
            },
          );

          return <host tag={props.tag} />;
        }

        export function App(props: { log: (s: string) => void }) {
          const [open, setOpen] = useState<bool>(false);
          const [tick, setTick] = useState<i32>(0);
          const list = useList<ItemInit>([{ tag: 1 }, { tag: 2 }]);

          return (
            <>
              <host
                onToggle={() => { setOpen(!open); }}
                onTick={() => { setTick(tick + 1); }}
              />
              <If when={open}>
                <List of={list}>
                  {(it) => <Entry tag={it.tag} tick={tick} log={props.log} />}
                </List>
              </If>
            </>
          );
        }
      `);

      const host = mod.App({ log: (s: string) => log.push(s) });
      expect(log).toEqual([]);

      // Tick while closed: nothing mounts or runs
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual([]);

      // Open branch: mounts list items with tick=1
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["E1:1", "E2:1"]);
      log.length = 0;

      // Steady-state tick while open
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["E1:2", "E2:2"]);
      log.length = 0;

      // Close branch: cascades cleanup to all list items
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["C1", "C2"]);
      log.length = 0;

      // Tick while closed again
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual([]);

      // Re-open branch: remounts fresh with tick=3
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["E1:3", "E2:3"]);
    });

    it("isolates multiple mounted instances of the same root component across updates and unmount", () => {
      const log1: number[] = [];
      const log2: number[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useResource, type i32 } from "levia-js";

        export function Counter(props: {
          init: i32;
          onLog: (v: number) => void;
          onClean: () => void;
        }) {
          const [n, setN] = useState<i32>(props.init);

          useEffect(() => {
            props.onLog(n);
          }, [n]);

          useResource(
            () => {},
            () => {
              props.onClean();
            },
          );

          return <host n={n} onInc={() => { setN(n + 1); }} />;
        }
      `);

      let clean1 = 0;
      let clean2 = 0;
      const h1 = mod.Counter({
        init: 10,
        onLog: (v: number) => log1.push(v),
        onClean: () => { clean1++; },
      });
      const h2 = mod.Counter({
        init: 100,
        onLog: (v: number) => log2.push(v),
        onClean: () => { clean2++; },
      });

      expect(log1).toEqual([10]);
      expect(log2).toEqual([100]);

      // Only instance 1 increments
      h1.props.onInc();
      runtime.flush();
      expect(log1).toEqual([10, 11]);
      expect(log2).toEqual([100]);

      // Only instance 2 increments
      h2.props.onInc();
      runtime.flush();
      expect(log1).toEqual([10, 11]);
      expect(log2).toEqual([100, 101]);

      // Unmount instance 1 (id 0 -> swap-removes instance 2 into row 0)
      mod.Counter_unmount(0);
      runtime.flush();
      expect(clean1).toBe(1);
      expect(clean2).toBe(0);

      // Instance 2 continues working cleanly after swap-remove
      h2.props.onInc();
      runtime.flush();
      expect(log1).toEqual([10, 11]);
      expect(log2).toEqual([100, 101, 102]);
    });

    it("wakes child <List> System when list.add/remove is triggered inside useEffect with NO atomic writes on Pass 2", () => {
      const mounted: number[] = [];
      const cleaned: number[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useList, useResource, List, type i32 } from "levia-js";

        type RowInit = { val: i32 };

        function Row(props: { val: i32; onMount: (v: number) => void; onClean: (v: number) => void }) {
          useResource(
            () => {
              props.onMount(props.val);
            },
            () => {
              props.onClean(props.val);
            },
          );
          return <host val={props.val} />;
        }

        export function EffectListDriver(props: {
          onMount: (v: number) => void;
          onClean: (v: number) => void;
        }) {
          const [cmd, setCmd] = useState<i32>(0);
          const rows = useList<RowInit>();

          useEffect(() => {
            if (cmd > 0) {
              rows.add({ val: cmd });
            } else if (cmd < 0) {
              rows.clear();
            }
          }, [cmd]);

          return (
            <>
              <host onCmd={(n: number) => { setCmd(n); }} />
              <List of={rows}>
                {(r) => <Row val={r.val} onMount={props.onMount} onClean={props.onClean} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.EffectListDriver({
        onMount: (v: number) => mounted.push(v),
        onClean: (v: number) => cleaned.push(v),
      });
      expect(mounted).toEqual([]);

      // Pass 1: cmd 0->10 runs effect -> queues rows.add({ val: 10 })
      host.props.onCmd(10);
      runtime.flushPass();
      expect(mounted).toEqual([]);

      // Pass 2: NO atomic was written in Pass 1, ONLY list command -> MUST still mount Row(10)!
      runtime.flushPass();
      expect(mounted).toEqual([10]);

      // Pass 1+2 converged via flush(): mounts Row(20)
      host.props.onCmd(20);
      runtime.flush();
      expect(mounted).toEqual([10, 20]);

      // Pass 1: cmd 20->-1 -> queues rows.clear()
      host.props.onCmd(-1);
      runtime.flushPass();
      expect(cleaned).toEqual([]);

      // Pass 2: ONLY list clear command -> MUST clean up both rows!
      runtime.flushPass();
      expect(cleaned.slice().sort()).toEqual([10, 20]);
    });

    it("handles child-to-parent callback writes and child useMemo combining parent + child atomics", () => {
      const parentLog: number[] = [];
      const childMemoLog: string[] = [];
      const childOnlyParentLog: string[] = [];
      const childHosts: Record<number, any> = {};

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type NodeInit = { nid: i32 };

        function Node(props: {
          nid: i32;
          base: Reactive<i32>;
          onBumpBase: () => void;
          onMemo: (s: string) => void;
          onBaseOnly: (s: string) => void;
        }) {
          const [offset, setOffset] = useState<i32>(0);
          const clamped = useMemo<i32>(() => (props.base + offset > 10 ? 10 : props.base + offset));

          useEffect(() => {
            props.onMemo(props.nid + ":" + clamped);
          }, [clamped]);

          useEffect(() => {
            props.onBaseOnly(props.nid + ":b=" + props.base);
          }, [props.base]);

          return (
            <host
              kind="node"
              nid={props.nid}
              onAddOffset={(d: number) => { setOffset(offset + d); }}
              onBumpParent={() => props.onBumpBase()}
            />
          );
        }

        export function App(props: {
          onParent: (v: number) => void;
          onMemo: (s: string) => void;
          onBaseOnly: (s: string) => void;
        }) {
          const [base, setBase] = useState<i32>(5);
          const nodes = useList<NodeInit>([{ nid: 1 }, { nid: 2 }]);

          useEffect(() => {
            props.onParent(base);
          }, [base]);

          return (
            <>
              <host kind="root" />
              <List of={nodes}>
                {(n) => (
                  <Node
                    nid={n.nid}
                    base={base}
                    onBumpBase={() => { setBase(base + 3); }}
                    onMemo={props.onMemo}
                    onBaseOnly={props.onBaseOnly}
                  />
                )}
              </List>
            </>
          );
        }
      `);

      const prevAdapter = runtime.setHostAdapter({
        createHost: () => ({ props: {} as Record<string, any> }),
        setHostProp: (h: any, k: string, v: unknown) => {
          h.props[k] = v;
          if (h.props.kind === "node" && k === "nid") {
            childHosts[v as number] = h;
          }
        },
        removeHost: () => {},
      });

      try {
        mod.App({
          onParent: (v: number) => parentLog.push(v),
          onMemo: (s: string) => childMemoLog.push(s),
          onBaseOnly: (s: string) => childOnlyParentLog.push(s),
        });
        expect(parentLog).toEqual([5]);
        expect(childMemoLog).toEqual(["1:5", "2:5"]);
        expect(childOnlyParentLog).toEqual(["1:b=5", "2:b=5"]);
        parentLog.length = 0;
        childMemoLog.length = 0;
        childOnlyParentLog.length = 0;

        // Child 1 mutates parent atomic via passed-down callback -> parent & BOTH children update
        childHosts[1].props.onBumpParent();
        runtime.flush();
        expect(parentLog).toEqual([8]);
        expect(childMemoLog).toEqual(["1:8", "2:8"]);
        expect(childOnlyParentLog).toEqual(["1:b=8", "2:b=8"]);
        parentLog.length = 0;
        childMemoLog.length = 0;
        childOnlyParentLog.length = 0;

        // Child 2 changes offset (0 -> 5, 8+5 clamped to 10) -> ONLY child 2 memo effect runs;
        // parent and baseOnly effects MUST NOT run!
        childHosts[2].props.onAddOffset(5);
        runtime.flush();
        expect(parentLog).toEqual([]);
        expect(childMemoLog).toEqual(["2:10"]);
        expect(childOnlyParentLog).toEqual([]);
        childMemoLog.length = 0;

        // Child 2 adds more offset (5 -> 10, still clamped to 10) -> memo unchanged -> ZERO effects run!
        childHosts[2].props.onAddOffset(5);
        runtime.flush();
        expect(parentLog).toEqual([]);
        expect(childMemoLog).toEqual([]);
        expect(childOnlyParentLog).toEqual([]);
      } finally {
        runtime.setHostAdapter(prevAdapter);
      }
    });

    it("converges cleanly when an effect iteratively writes back to its own dependency (self-feedback loop)", () => {
      const seen: number[] = [];
      const siblingSeen: number[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";

        export function Countdown(props: {
          onStep: (n: number) => void;
          onSib: (n: number) => void;
        }) {
          const [n, setN] = useState<i32>(0);
          const [sib, setSib] = useState<i32>(100);

          useEffect(() => {
            props.onStep(n);
            if (n > 0 && n < 3) {
              setN(n + 1);
            }
          }, [n]);

          useEffect(() => {
            props.onSib(sib);
          }, [sib]);

          return (
            <host
              onStart={() => { setN(1); }}
              onBumpSib={() => { setSib(sib + 1); }}
            />
          );
        }
      `);

      const host = mod.Countdown({
        onStep: (v: number) => seen.push(v),
        onSib: (v: number) => siblingSeen.push(v),
      });
      expect(seen).toEqual([0]);
      expect(siblingSeen).toEqual([100]);

      // Start 1 -> 2 -> 3 across 3 explicit passes
      host.props.onStart();
      runtime.flushPass(); // Pass 1: n=1, stages setN(2)
      expect(seen).toEqual([0, 1]);
      runtime.flushPass(); // Pass 2: n=2, stages setN(3)
      expect(seen).toEqual([0, 1, 2]);
      runtime.flushPass(); // Pass 3: n=3, stops writing & converges
      expect(seen).toEqual([0, 1, 2, 3]);
      runtime.flushPass(); // Pass 4: converged
      expect(seen).toEqual([0, 1, 2, 3]);

      // Now touch sibling only: n__prev MUST have synced after Pass 3 so n does NOT re-run!
      host.props.onBumpSib();
      runtime.flush();
      expect(seen).toEqual([0, 1, 2, 3]);
      expect(siblingSeen).toEqual([100, 101]);
    });

    it("keeps <If> branch isolated when branch condition is false and initializes inner atomics on mount", () => {
      const log: string[] = [];

      const mod = loadSource(`
        import { useState, useMemo, useEffect, If, type Reactive, type bool, type i32 } from "levia-js";

        function BranchChild(props: { base: Reactive<i32>; log: (s: string) => void }) {
          const [own, setOwn] = useState<i32>(10);
          const total = useMemo<i32>(() => props.base + own);

          useEffect(() => {
            props.log("child:" + total);
          }, [total]);

          return <host total={total} onIncOwn={() => { setOwn(own + 1); }} />;
        }

        export function App(props: { log: (s: string) => void }) {
          const [show, setShow] = useState<bool>(false);
          const [base, setBase] = useState<i32>(1);
          const [noise, setNoise] = useState<i32>(0);

          return (
            <>
              <host
                onToggle={() => { setShow(!show); }}
                onSetBase={(v: number) => { setBase(v); }}
                onNoise={() => { setNoise(noise + 1); }}
              />
              <If when={show}>
                <BranchChild base={base} log={props.log} />
              </If>
            </>
          );
        }
      `);

      const host = mod.App({ log: (s: string) => log.push(s) });
      expect(log).toEqual([]);

      // While unmounted, base & noise changes must NOT run branch child
      host.props.onSetBase(5);
      host.props.onNoise();
      runtime.flush();
      expect(log).toEqual([]);

      // Toggle on: inner atomic initializes to 10, total = 5 + 10 = 15
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["child:15"]);

      // Noise only while mounted: branch child must NOT re-run
      host.props.onNoise();
      runtime.flush();
      expect(log).toEqual(["child:15"]);

      // Base changes while mounted: total = 20 + 10 = 30
      host.props.onSetBase(20);
      runtime.flush();
      expect(log).toEqual(["child:15", "child:30"]);
    });
  });

  describe("7. Orthogonal Bit-Width vs Reactive<T> / Source<T> prop semantics", () => {
    it("freezes non-Reactive props on mount (even when a Source<T> or expression is passed) across <If> remounts", () => {
      const log: string[] = [];

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useResource, If, type Reactive, type bool, type i32 } from "levia-js";

        function SnapshotBadge(props: {
          frozenVal: i32;
          liveVal: Reactive<i32>;
          log: (s: string) => void;
        }) {
          const sum = useMemo<i32>(() => props.frozenVal + props.liveVal);

          useEffect(() => {
            props.log("eff:f=" + props.frozenVal + ":l=" + props.liveVal + ":sum=" + sum);
          }, [props.liveVal]);

          useResource(
            () => {},
            () => {
              props.log("clean:f=" + props.frozenVal + ":l=" + props.liveVal);
            },
          );

          return <host frozen={props.frozenVal} live={props.liveVal} />;
        }

        export function App(props: { log: (s: string) => void }) {
          const [show, setShow] = useState<bool>(false);
          const [count, setCount] = useState<i32>(10);
          const [live, setLive] = useState<i32>(1);

          return (
            <>
              <host
                onToggle={() => { setShow(!show); }}
                onSetCount={(v: number) => { setCount(v); }}
                onSetLive={(v: number) => { setLive(v); }}
              />
              <If when={show}>
                <SnapshotBadge frozenVal={count} liveVal={live} log={props.log} />
              </If>
            </>
          );
        }
      `);

      const host = mod.App({ log: (s: string) => log.push(s) });
      expect(log).toEqual([]);

      // Update count to 25 BEFORE mounting SnapshotBadge
      host.props.onSetCount(25);
      runtime.flush();
      expect(log).toEqual([]);

      // Mount SnapshotBadge: frozenVal snapshots 25 at mount time
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["eff:f=25:l=1:sum=26"]);
      log.length = 0;

      // Mutate parent count to 99: frozenVal MUST stay 25 and MUST NOT trigger SnapshotBadge!
      host.props.onSetCount(99);
      runtime.flush();
      expect(log).toEqual([]);

      // Mutate liveVal to 2: effect runs and STILL reads frozenVal=25!
      host.props.onSetLive(2);
      runtime.flush();
      expect(log).toEqual(["eff:f=25:l=2:sum=27"]);
      log.length = 0;

      // Unmount: cleanup reads frozenVal=25 and liveVal=2
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["clean:f=25:l=2"]);
      log.length = 0;

      // Remount when count=99: fresh mount snapshots 99!
      host.props.onToggle();
      runtime.flush();
      expect(log).toEqual(["eff:f=99:l=2:sum=101"]);
    });

    it("rejects Source<T> props, non-fixed-width Reactive<T>, Reactive bit-width mismatches, and plain scalar effect deps", () => {
      // 1. Source<T> prop is forbidden
      expect(() =>
        compile(
          `
          import { type Source, type i32 } from "levia-js";
          export function Bad(props: { x: Source<i32> }) {
            return <host x={props.x} />;
          }
          `,
          "BadSourceProp.tsx",
        ),
      ).toThrow(/Source<T> props are forbidden/);

      // 2. Reactive<object> (non-scalar type) is forbidden
      expect(() =>
        compile(
          `
          import { type Reactive } from "levia-js";
          export function Bad(props: { x: Reactive<object> }) {
            return <host x={props.x} />;
          }
          `,
          "BadReactiveWidth.tsx",
        ),
      ).toThrow(/Unsupported scalar type "object"/);

      // 3. Bit-width mismatch between Reactive<f32> and Reactive<i32>
      expect(() =>
        compile(
          `
          import { useState, type Reactive, type f32, type i32 } from "levia-js";
          function Child(props: { v: Reactive<i32> }) {
            return <host v={props.v} />;
          }
          export function App() {
            const [x, setX] = useState<f32>(1.5);
            return <Child v={x} />;
          }
          `,
          "WidthMismatch.tsx",
        ),
      ).toThrow(/expects Reactive<i32>, but received Reactive<f32>/);

      // 4. Plain fixed-width prop (i32) is frozen, NOT allowed in useEffect deps
      expect(() =>
        compile(
          `
          import { useEffect, type i32 } from "levia-js";
          export function BadDep(props: { x: i32 }) {
            useEffect(() => { void props.x; }, [props.x]);
            return <host />;
          }
          `,
          "PlainDep.tsx",
        ),
      ).toThrow(/Unknown dependency "props\.x"/);

      // 5. <List> item field (f32) is frozen, NOT allowed for Reactive<f32> prop
      expect(() =>
        compile(
          `
          import { useList, List, type Reactive, type f32 } from "levia-js";
          type Item = { x: f32 };
          function Child(props: { x: Reactive<f32> }) {
            return <host x={props.x} />;
          }
          export function App() {
            const list = useList<Item>([{ x: 1 }]);
            return <List of={list}>{(item) => <Child x={item.x} />}</List>;
          }
          `,
          "ListFieldReactive.tsx",
        ),
      ).toThrow(/Reactive prop "x"/);
    });

    it("does not allocate __item_*__prev columns for frozen <List> list fields", () => {
      const { code } = compile(
        `
        import { useState, useEffect, useList, List, type Reactive, type f32, type i32 } from "levia-js";
        type PInit = { x: f32; y: f32 };
        function Particle(props: { x: f32; y: f32; tick: Reactive<i32> }) {
          const [px, setPx] = useState<f32>(props.x);
          useEffect(() => {
            if (props.tick > 0) setPx(px + props.y);
          }, [props.tick]);
          return <host x={px} />;
        }
        export function App() {
          const [tick, setTick] = useState<i32>(0);
          const list = useList<PInit>([{ x: 1, y: 2 }]);
          return (
            <>
              <host onTick={() => { setTick(tick + 1); }} />
              <List of={list}>{(it) => <Particle x={it.x} y={it.y} tick={tick} />}</List>
            </>
          );
        }
        `,
        "NoItemPrev.tsx",
      );

      expect(code).toContain("__item_x:");
      expect(code).toContain("__item_y:");
      expect(code).not.toContain("__item_x__prev");
      expect(code).not.toContain("__item_y__prev");
    });

    it("syncs upstream memo__prev when upstream Operator is skipped in Pass 2 while downstream Operator wakes on another dep", () => {
      const memoLog: string[] = [];
      const otherLog: string[] = [];

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type RowInit = { k: i32 };

        function Row(props: {
          k: i32;
          memoM: Reactive<i32>;
          other: Reactive<i32>;
          onMemo: (s: string) => void;
          onOther: (s: string) => void;
        }) {
          useEffect(() => {
            props.onMemo(props.k + ":" + props.memoM);
          }, [props.memoM]);

          useEffect(() => {
            props.onOther(props.k + ":" + props.other);
          }, [props.other]);

          return <host k={props.k} />;
        }

        export function App(props: { onMemo: (s: string) => void; onOther: (s: string) => void }) {
          const [raw, setRaw] = useState<i32>(1);
          const [other, setOther] = useState<i32>(0);
          const memoM = useMemo<i32>(() => raw * 2);
          const rows = useList<RowInit>([{ k: 1 }, { k: 2 }]);

          return (
            <>
              <host
                onSetRaw={(v: number) => { setRaw(v); }}
                onSetOther={(v: number) => { setOther(v); }}
              />
              <List of={rows}>
                {(r) => (
                  <Row
                    k={r.k}
                    memoM={memoM}
                    other={other}
                    onMemo={props.onMemo}
                    onOther={props.onOther}
                  />
                )}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onMemo: (s: string) => memoLog.push(s),
        onOther: (s: string) => otherLog.push(s),
      });

      expect(memoLog).toEqual(["1:2", "2:2"]);
      expect(otherLog).toEqual(["1:0", "2:0"]);
      memoLog.length = 0;
      otherLog.length = 0;

      // Round 1: only raw changes -> memoM changes 2 -> 4 -> only memo effect runs
      host.props.onSetRaw(2);
      runtime.flush();
      expect(memoLog).toEqual(["1:4", "2:4"]);
      expect(otherLog).toEqual([]);
      memoLog.length = 0;

      // Round 2: only other changes (upstream memoM does NOT recompute and may be skipped!).
      // Downstream Row wakes up on `other`, and memoM__prev MUST already be synced to 4 so memoLog stays EMPTY!
      host.props.onSetOther(9);
      runtime.flush();
      expect(memoLog).toEqual([]);
      expect(otherLog).toEqual(["1:9", "2:9"]);
    });
  });

  describe("11. M2 Steady-State Columnar Fast Path & Same-Dep Fusion Safety", () => {
    it("preserves exact semantics with non-adjacent same-dep pure memos interleaved with cold hooks", () => {
      const hotLog: string[] = [];
      const coldLog: string[] = [];

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type RowInit = { init: i32 };

        function Row(props: {
          init: i32;
          tick: Reactive<i32>;
          cold: Reactive<i32>;
          onHot: (s: string) => void;
          onCold: (s: string) => void;
        }) {
          const hot1 = useMemo<i32>(() => props.tick + props.init);
          const coldM = useMemo<i32>(() => props.cold * 10 + props.init);
          useEffect(() => {
            props.onCold(props.init + ":" + coldM);
          }, [coldM]);
          const hot2 = useMemo<i32>(() => props.tick * 2 + props.init);
          useEffect(() => {
            props.onHot(props.init + ":" + hot1 + ":" + hot2);
          }, [props.tick]);
          return <host a={hot1} b={hot2} c={coldM} />;
        }

        export function App(props: { onHot: (s: string) => void; onCold: (s: string) => void }) {
          const [tick, setTick] = useState<i32>(1);
          const [cold, setCold] = useState<i32>(0);
          const rows = useList<RowInit>([{ init: 1 }, { init: 2 }]);
          return (
            <>
              <host
                onTick={() => { setTick(tick + 1); }}
                onCold={() => { setCold(cold + 1); }}
              />
              <List of={rows}>
                {(r) => <Row init={r.init} tick={tick} cold={cold} onHot={props.onHot} onCold={props.onCold} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onHot: (s: string) => hotLog.push(s),
        onCold: (s: string) => coldLog.push(s),
      });

      expect(hotLog).toEqual(["1:2:3", "2:3:4"]);
      expect(coldLog).toEqual(["1:1", "2:2"]);
      hotLog.length = 0;
      coldLog.length = 0;

      // Steady-state hot-only update
      host.props.onTick();
      runtime.flush();
      expect(hotLog).toEqual(["1:3:5", "2:4:6"]);
      expect(coldLog).toEqual([]);
      hotLog.length = 0;

      // Steady-state cold-only update
      host.props.onCold();
      runtime.flush();
      expect(hotLog).toEqual([]);
      expect(coldLog).toEqual(["1:11", "2:12"]);
      coldLog.length = 0;

      // Simultaneous hot + cold update
      host.props.onTick();
      host.props.onCold();
      runtime.flush();
      expect(hotLog).toEqual(["1:4:7", "2:5:8"]);
      expect(coldLog).toEqual(["1:21", "2:22"]);
    });

    it("never reorders a pure memo past an effect that reads it, nor reorders side-effecting effects across each other", () => {
      const order: string[] = [];

      const mod = loadSource(`
        import { useState, useMemo, useEffect, type i32 } from "levia-js";

        export function OrderGuard(props: { log: (s: string) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const [other, setOther] = useState<i32>(0);

          const m1 = useMemo<i32>(() => tick + 10);

          useEffect(() => {
            props.log("E1:" + tick + ":" + m1);
          }, [tick]);

          // Reads m1 (not in deps!) when other changes — m1 MUST be updated BEFORE this effect runs!
          useEffect(() => {
            props.log("MID:" + other + ":" + m1);
          }, [other]);

          const m2 = useMemo<i32>(() => tick * 3);

          // Same dep [tick] as E1, separated by side-effecting MID -> MUST remain AFTER MID!
          useEffect(() => {
            props.log("E2:" + tick + ":" + m2);
          }, [tick]);

          return (
            <host
              onBoth={() => {
                setTick(tick + 1);
                setOther(other + 1);
              }}
              onTickOnly={() => {
                setTick(tick + 1);
              }}
            />
          );
        }
      `);

      const host = mod.OrderGuard({ log: (s: string) => order.push(s) });
      expect(order).toEqual(["E1:0:10", "MID:0:10", "E2:0:0"]);
      order.length = 0;

      // Simultaneous tick + other: m1 updates before MID, and E1 -> MID -> E2 order is preserved!
      host.props.onBoth();
      runtime.flush();
      expect(order).toEqual(["E1:1:11", "MID:1:11", "E2:1:3"]);
      order.length = 0;

      // Tick only: MID does not run, E1 -> E2 order preserved
      host.props.onTickOnly();
      runtime.flush();
      expect(order).toEqual(["E1:2:12", "E2:2:6"]);
    });

    it("propagates partial-row useMemo deltas accurately across columnar steady loops", () => {
      const triggered: string[] = [];
      const rowSetters = new Map<number, (v: number) => void>();

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type i32 } from "levia-js";

        type RowInit = { idx: i32; init: i32 };

        function Row(props: {
          idx: i32;
          init: i32;
          onSetter: (idx: number, fn: (v: number) => void) => void;
          onTrig: (s: string) => void;
        }) {
          const [raw, setRaw] = useState<i32>(props.init);
          const clamped = useMemo<i32>(() => (raw > 10 ? 10 : raw));

          useEffect(() => {
            props.onTrig(props.idx + "=" + clamped);
          }, [clamped]);

          props.onSetter(props.idx, (v: number) => {
            setRaw(v);
          });

          return <host v={clamped} />;
        }

        export function App(props: {
          onSetter: (idx: number, fn: (v: number) => void) => void;
          onTrig: (s: string) => void;
        }) {
          const rows = useList<RowInit>([
            { idx: 0, init: 5 },
            { idx: 1, init: 10 },
            { idx: 2, init: 3 },
          ]);
          return (
            <>
              <host kind="root" />
              <List of={rows}>
                {(r) => <Row idx={r.idx} init={r.init} onSetter={props.onSetter} onTrig={props.onTrig} />}
              </List>
            </>
          );
        }
      `);

      mod.App({
        onSetter: (idx: number, fn: (v: number) => void) => rowSetters.set(idx, fn),
        onTrig: (s: string) => triggered.push(s),
      });
      expect(triggered).toEqual(["0=5", "1=10", "2=3"]);
      triggered.length = 0;

      // Row 0 changes clamped (5 -> 8); Row 1 changes raw (10 -> 15) but clamped stays 10!
      rowSetters.get(0)!(8);
      rowSetters.get(1)!(15);
      runtime.flush();
      expect(triggered).toEqual(["0=8"]);
      triggered.length = 0;

      // Next round: Row 2 changes raw (3 -> 4). Row 0's clamped__prev MUST have synced to 8!
      rowSetters.get(2)!(4);
      runtime.flush();
      expect(triggered).toEqual(["2=4"]);
    });

    it("handles steady-state <If> guarded hooks and seamlessly falls back to lifecycle path on branch flip", () => {
      const log: string[] = [];
      const rowToggle = new Map<number, () => void>();

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useResource, useList, List, If, type Reactive, type i32, type bool } from "levia-js";

        type RowInit = { idx: i32; active: bool };

        function ActivePanel(props: { idx: i32; tick: Reactive<i32>; onLog: (s: string) => void }) {
          const doubled = useMemo<i32>(() => props.tick * 2);
          useEffect(() => {
            props.onLog("active:" + props.idx + ":" + doubled);
          }, [doubled]);
          useResource(
            () => {},
            () => {
              props.onLog("cleanup:" + props.idx + ":" + props.tick);
            },
          );
          return <host panel={doubled} />;
        }

        function Row(props: {
          idx: i32;
          active: bool;
          tick: Reactive<i32>;
          onLog: (s: string) => void;
          onToggle: (idx: number, fn: () => void) => void;
        }) {
          const [show, setShow] = useState<bool>(props.active);
          props.onToggle(props.idx, () => {
            setShow(!show);
          });
          return (
            <If when={show}>
              <ActivePanel idx={props.idx} tick={props.tick} onLog={props.onLog} />
            </If>
          );
        }

        export function App(props: {
          onLog: (s: string) => void;
          onToggle: (idx: number, fn: () => void) => void;
        }) {
          const [tick, setTick] = useState<i32>(1);
          const rows = useList<RowInit>([
            { idx: 0, active: true },
            { idx: 1, active: false },
          ]);
          return (
            <>
              <host onTick={() => { setTick(tick + 1); }} />
              <List of={rows}>
                {(r) => (
                  <Row
                    idx={r.idx}
                    active={r.active}
                    tick={tick}
                    onLog={props.onLog}
                    onToggle={props.onToggle}
                  />
                )}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onLog: (s: string) => log.push(s),
        onToggle: (idx: number, fn: () => void) => rowToggle.set(idx, fn),
      });
      expect(log).toEqual(["active:0:2"]);
      log.length = 0;

      // Steady state: branch condition unchanged, only tick changes -> only row 0 runs
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["active:0:4"]);
      log.length = 0;

      // Branch flip + tick change in same round -> row 0 cleans up, row 1 mounts ONCE with new tick=3 (no double trigger!)
      rowToggle.get(0)!();
      rowToggle.get(1)!();
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["active:1:6", "cleanup:0:3"]);
      log.length = 0;

      // Back to steady state: only row 1 runs now
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["active:1:8"]);
    });

    it("falls back to lifecycle path when row add/remove coincides with steady tick update, then resumes steady path", () => {
      const log: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useResource, useList, List, type Reactive, type i32 } from "levia-js";

        type RowInit = { tag: i32 };

        function Row(props: { tag: i32; tick: Reactive<i32>; onLog: (s: string) => void }) {
          useEffect(() => {
            props.onLog("run:" + props.tag + ":" + props.tick);
          }, [props.tick]);
          useResource(
            () => {},
            () => {
              props.onLog("bye:" + props.tag + ":" + props.tick);
            },
          );
          return <host tag={props.tag} tick={props.tick} />;
        }

        export function App(props: { onLog: (s: string) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const rows = useList<RowInit>([{ tag: 1 }, { tag: 2 }]);
          let firstId = 0;
          for (const it of rows) {
            if (it.tag === 1) firstId = it.id;
          }
          return (
            <>
              <host
                onTick={() => { setTick(tick + 1); }}
                onMutateAndTick={() => {
                  rows.remove(firstId);
                  rows.add({ tag: 3 });
                  setTick(tick + 1);
                }}
              />
              <List of={rows}>
                {(r) => <Row tag={r.tag} tick={tick} onLog={props.onLog} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({ onLog: (s: string) => log.push(s) });
      expect(log).toEqual(["run:1:0", "run:2:0"]);
      log.length = 0;

      // Steady round
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["run:1:1", "run:2:1"]);
      log.length = 0;

      // Simultaneous delete(tag=1) + add(tag=3) + tick(1->2)
      // tag=1 skips update & cleans up; tag=2 updates; tag=3 runs init ONCE with tick=2
      host.props.onMutateAndTick();
      runtime.flush();
      expect(log).toEqual(["run:2:2", "run:3:2", "bye:1:2"]);
      log.length = 0;

      // Back to steady round
      host.props.onTick();
      runtime.flush();
      expect(log.sort()).toEqual(["run:2:3", "run:3:3"]);
    });

    it("supports multiple mounted instances of the same root table (count > 1) in steady state", () => {
      const log: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";

        export function Counter(props: { label: string; onLog: (s: string) => void }) {
          const [n, setN] = useState<i32>(0);
          useEffect(() => {
            props.onLog(props.label + ":" + n);
          }, [n]);
          return <host val={n} onInc={() => { setN(n + 1); }} />;
        }
      `);

      const h1 = mod.Counter({ label: "A", onLog: (s: string) => log.push(s) });
      const h2 = mod.Counter({ label: "B", onLog: (s: string) => log.push(s) });
      expect(log).toEqual(["A:0", "B:0"]);
      log.length = 0;

      // Update second instance only
      h2.props.onInc();
      runtime.flush();
      expect(log).toEqual(["B:1"]);
      log.length = 0;

      // Update both instances
      h1.props.onInc();
      h2.props.onInc();
      runtime.flush();
      expect(log).toEqual(["A:1", "B:2"]);
    });

    it("preserves generational __id / __myGen guards for callbacks registered inside steady-state effects", () => {
      const savedCallbacks: Array<() => void> = [];
      const seen: string[] = [];

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type RowInit = { tag: i32 };

        function Row(props: {
          tag: i32;
          tick: Reactive<i32>;
          save: (fn: () => void) => void;
          onSeen: (s: string) => void;
        }) {
          const [local, setLocal] = useState<i32>(0);

          useEffect(() => {
            if (props.tick > 0) {
              props.save(() => {
                setLocal(local + 10);
              });
            }
          }, [props.tick]);

          useEffect(() => {
            props.onSeen(props.tag + ":" + local);
          }, [local]);

          return <host v={local} />;
        }

        export function App(props: { save: (fn: () => void) => void; onSeen: (s: string) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const rows = useList<RowInit>([{ tag: 1 }]);
          let firstId = 0;
          for (const it of rows) firstId = it.id;
          return (
            <>
              <host
                onTick={() => { setTick(tick + 1); }}
                onRemove={() => { rows.remove(firstId); }}
              />
              <List of={rows}>
                {(r) => <Row tag={r.tag} tick={tick} save={props.save} onSeen={props.onSeen} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        save: (fn: () => void) => savedCallbacks.push(fn),
        onSeen: (s: string) => seen.push(s),
      });
      expect(seen).toEqual(["1:0"]);
      seen.length = 0;

      // Steady tick registers callback capturing (__id, __myGen)
      host.props.onTick();
      runtime.flush();
      expect(savedCallbacks.length).toBe(1);

      // Invoke callback while alive -> updates local
      savedCallbacks[0]();
      runtime.flush();
      expect(seen).toEqual(["1:10"]);
      seen.length = 0;

      // Remove row, then invoke stale callback -> must be safely ignored by gen check!
      host.props.onRemove();
      runtime.flush();
      savedCallbacks[0]();
      runtime.flush();
      expect(seen).toEqual([]);
    });
  });

  describe("12. M3 Adaptive Sparse Bitset Dispatch (w & -w + clz32 Jump Table)", () => {
    it("commits and syncs prev accurately across multi-word wide tables (36 cols) using sparse column dispatch", () => {
      const log: string[] = [];
      const N = 36;
      const decls = Array.from({ length: N }, (_, i) => `const [c${i}, setC${i}] = useState<i32>(${i});`).join("\n");
      const effects = [0, 15, 29, 30, 35]
        .map((i) => `useEffect(() => { props.onLog("c${i}=" + c${i}); }, [c${i}]);`)
        .join("\n");

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";
        export function Wide36(props: { onLog: (s: string) => void }) {
          ${decls}
          ${effects}
          return (
            <host
              onSet0={(v: number) => { setC0(v); }}
              onSet29={(v: number) => { setC29(v); }}
              onSet30={(v: number) => { setC30(v); }}
              onSet35={(v: number) => { setC35(v); }}
              onSetBothWords={() => { setC0(c0 + 10); setC35(c35 + 10); }}
            />
          );
        }
      `);

      const host = mod.Wide36({ onLog: (s: string) => log.push(s) });
      expect(log).toEqual(["c0=0", "c15=15", "c29=29", "c30=30", "c35=35"]);
      log.length = 0;

      // Update word0 boundary bit (bit 29)
      host.props.onSet29(129);
      runtime.flush();
      expect(log).toEqual(["c29=129"]);
      log.length = 0;

      // Update word1 first bit (bit 0 of word1 -> col 30); c29__prev MUST have synced!
      host.props.onSet30(130);
      runtime.flush();
      expect(log).toEqual(["c30=130"]);
      log.length = 0;

      // Simultaneous updates across word0 and word1
      host.props.onSetBothWords();
      runtime.flush();
      expect(log).toEqual(["c0=10", "c35=45"]);
      log.length = 0;

      // Update word0 only again -> c35__prev MUST have synced!
      host.props.onSet0(99);
      runtime.flush();
      expect(log).toEqual(["c0=99"]);
    });

    it("deduplicates multi-dep hooks and preserves exact source order in wide operators (>= 12 groups)", () => {
      const order: string[] = [];
      const N = 16;
      const decls = Array.from({ length: N }, (_, i) => `const [c${i}, setC${i}] = useState<i32>(0);`).join("\n");
      const effects = Array.from(
        { length: N },
        (_, i) => `useEffect(() => { props.log("E" + ${i} + ":" + c${i}); }, [c${i}]);`,
      ).join("\n");

      const mod = loadSource(`
        import { useState, useEffect, type i32 } from "levia-js";
        export function WideOrder(props: { log: (s: string) => void }) {
          ${decls}
          // Shared hook placed BEFORE E15 and AFTER nothing -> depends on both c15 and c0
          useEffect(() => {
            props.log("SHARED_EARLY:" + c0 + ":" + c15);
          }, [c15, c0]);
          ${effects}
          // Second shared hook at end -> depends on c0 and c15
          useEffect(() => {
            props.log("SHARED_LATE:" + c0 + ":" + c15);
          }, [c0, c15]);
          return (
            <host
              onBoth={() => { setC0(c0 + 1); setC15(c15 + 2); }}
              onReverseOnly15={() => { setC15(c15 + 1); }}
            />
          );
        }
      `);

      const host = mod.WideOrder({ log: (s: string) => order.push(s) });
      order.length = 0;

      // Both c0 and c15 change simultaneously:
      // SHARED_EARLY runs ONCE first, then E0, then E15, then SHARED_LATE ONCE!
      host.props.onBoth();
      runtime.flush();
      expect(order).toEqual(["SHARED_EARLY:1:2", "E0:1", "E15:2", "SHARED_LATE:1:2"]);
      order.length = 0;

      // Only c15 changes -> E0 must NOT run
      host.props.onReverseOnly15();
      runtime.flush();
      expect(order).toEqual(["SHARED_EARLY:1:3", "E15:3", "SHARED_LATE:1:3"]);
    });

    it("cascades same-pass useMemo across multiple hook bitset words (hm0 -> hm0 and hm0 -> hm2) and skips unchanged memo", () => {
      const log: string[] = [];
      const N = 36;
      const decls = Array.from({ length: N }, (_, i) => `const [c${i}, setC${i}] = useState<i32>(${i});`).join("\n");
      // First 36 groups: memos (m0 clamped at 10 to test unchanged skip; m1..m35 normal)
      const memos = Array.from({ length: N }, (_, i) =>
        i === 0
          ? `const m0 = useMemo<i32>(() => (c0 > 10 ? 10 : c0));`
          : `const m${i} = useMemo<i32>(() => c${i} * 2);`,
      ).join("\n");
      // Next 36 groups: effects in hm1/hm2 depending on m0..m35
      const effects = Array.from(
        { length: N },
        (_, i) => `useEffect(() => { props.log("eff${i}=" + m${i}); }, [m${i}]);`,
      ).join("\n");

      const mod = loadSource(`
        import { useState, useMemo, useEffect, type i32 } from "levia-js";
        export function CascadeWide(props: { log: (s: string) => void }) {
          ${decls}
          ${memos}
          // Same-word downstream memo (in hm1 right after m0..m35) depending on m0
          const m0Doubled = useMemo<i32>(() => m0 * 10);
          ${effects}
          useEffect(() => { props.log("m0D=" + m0Doubled); }, [m0Doubled]);
          return (
            <host
              onSet0={(v: number) => { setC0(v); }}
              onSet35={(v: number) => { setC35(v); }}
            />
          );
        }
      `);

      const host = mod.CascadeWide({ log: (s: string) => log.push(s) });
      log.length = 0;

      // c0: 0 -> 5 => m0: 0 -> 5 => cascades across words to m0Doubled (hm1) and eff0 (hm1) and m0D (hm2)!
      host.props.onSet0(5);
      runtime.flush();
      expect(log).toEqual(["eff0=5", "m0D=50"]);
      log.length = 0;

      // c0: 5 -> 10 => m0: 5 -> 10
      host.props.onSet0(10);
      runtime.flush();
      expect(log).toEqual(["eff0=10", "m0D=100"]);
      log.length = 0;

      // c0: 10 -> 20 => m0 stays clamped at 10 => downstream eff0 & m0Doubled MUST NOT trigger!
      host.props.onSet0(20);
      runtime.flush();
      expect(log).toEqual([]);

      // c35: 35 -> 40 => m35 (hm1) cascades to eff35 (hm2)
      host.props.onSet35(40);
      runtime.flush();
      expect(log).toEqual(["eff35=80"]);
    });

    it("supports sparse bitset dispatch on multi-row <List> wide operators", () => {
      const log: string[] = [];
      const rowColdSetters = new Map<number, () => void>();
      const NCOLD = 14;
      const coldSources = Array.from({ length: NCOLD }, (_, i) => `const [k${i}, setK${i}] = useState<i32>(0);`).join("\n");
      const coldEffects = Array.from(
        { length: NCOLD },
        (_, i) => `useEffect(() => { if (k${i} > 0) props.log("cold${i}:" + props.idx + ":" + k${i}); }, [k${i}]);`,
      ).join("\n");

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type Reactive, type i32 } from "levia-js";
        type RowInit = { idx: i32 };
        function WideRow(props: {
          idx: i32;
          tick: Reactive<i32>;
          log: (s: string) => void;
          onCap: (idx: number, fn: () => void) => void;
        }) {
          ${coldSources}
          useEffect(() => {
            if (props.tick > 0) props.log("hot:" + props.idx + ":" + props.tick);
          }, [props.tick]);
          ${coldEffects}
          props.onCap(props.idx, () => { setK12(k12 + 1); });
          return <host v={k12} />;
        }
        export function App(props: { log: (s: string) => void; onCap: (idx: number, fn: () => void) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const rows = useList<RowInit>([{ idx: 0 }, { idx: 1 }]);
          return (
            <>
              <host onTick={() => { setTick(tick + 1); }} />
              <List of={rows}>
                {(r) => <WideRow idx={r.idx} tick={tick} log={props.log} onCap={props.onCap} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        log: (s: string) => log.push(s),
        onCap: (idx: number, fn: () => void) => rowColdSetters.set(idx, fn),
      });
      expect(log).toEqual([]);

      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["hot:0:1", "hot:1:1"]);
      log.length = 0;

      rowColdSetters.get(1)!();
      runtime.flush();
      expect(log).toEqual(["cold12:1:1"]);
    });

    it("adaptively emits Math.clz32 Jump Tables only for wide tables/operators and keeps narrow tables flat", () => {
      const wideCols = Array.from({ length: 16 }, (_, i) => `const [c${i}, setC${i}] = useState<i32>(${i});`).join("\n");
      const wideEffs = Array.from(
        { length: 16 },
        (_, i) => `useEffect(() => { props.sink.v = c${i}; }, [c${i}]);`,
      ).join("\n");
      const wideCode = compile(
        `
        import { useState, useEffect, type i32 } from "levia-js";
        export function Wide(props: { sink: { v: number } }) {
          ${wideCols}
          ${wideEffs}
          return <host onBump={() => { setC0(c0 + 1); }} />;
        }
        `,
        "Wide.tsx",
      ).code;

      const narrowCode = compile(
        `
        import { useState, useEffect, type i32 } from "levia-js";
        export function Narrow(props: { sink: { v: number } }) {
          const [a, setA] = useState<i32>(0);
          const [b, setB] = useState<i32>(0);
          useEffect(() => { props.sink.v = a; }, [a]);
          useEffect(() => { props.sink.v = b; }, [b]);
          return <host onBump={() => { setA(a + 1); }} />;
        }
        `,
        "Narrow.tsx",
      ).code;

      expect(wideCode).toContain("Math.clz32");
      expect(narrowCode).not.toContain("Math.clz32");
    });
  });

  describe("13. M4 L2 Adaptive Selection Vector (Mini-DBSP Join Differential Safety)", () => {
    it("syncs prevDeltaSel without ghost triggers when consecutive rounds mutate DIFFERENT rows of the same column", () => {
      const logA: string[] = [];
      const logB: string[] = [];
      const setA = new Map<number, (v: number) => void>();
      const setB = new Map<number, (v: number) => void>();

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type i32 } from "levia-js";
        type RowInit = { idx: i32 };
        function Row(props: {
          idx: i32;
          onLogA: (s: string) => void;
          onLogB: (s: string) => void;
          onCap: (idx: number, fa: (v: number) => void, fb: (v: number) => void) => void;
        }) {
          const [a, setA] = useState<i32>(0);
          const [b, setB] = useState<i32>(0);
          useEffect(() => { props.onLogA(props.idx + ":" + a); }, [a]);
          useEffect(() => { props.onLogB(props.idx + ":" + b); }, [b]);
          props.onCap(
            props.idx,
            (v: number) => { setA(v); },
            (v: number) => { setB(v); },
          );
          return <host a={a} b={b} />;
        }
        export function App(props: {
          onLogA: (s: string) => void;
          onLogB: (s: string) => void;
          onCap: (idx: number, fa: (v: number) => void, fb: (v: number) => void) => void;
        }) {
          const rows = useList<RowInit>([{ idx: 0 }, { idx: 1 }, { idx: 2 }, { idx: 3 }]);
          return (
            <>
              <host kind="root" />
              <List of={rows}>
                {(r) => <Row idx={r.idx} onLogA={props.onLogA} onLogB={props.onLogB} onCap={props.onCap} />}
              </List>
            </>
          );
        }
      `);

      mod.App({
        onLogA: (s: string) => logA.push(s),
        onLogB: (s: string) => logB.push(s),
        onCap: (idx: number, fa: (v: number) => void, fb: (v: number) => void) => {
          setA.set(idx, fa);
          setB.set(idx, fb);
        },
      });
      logA.length = 0;
      logB.length = 0;

      // Round 1: mutate row 0 col a
      setA.get(0)!(10);
      runtime.flush();
      expect(logA).toEqual(["0:10"]);
      expect(logB).toEqual([]);
      logA.length = 0;

      // Round 2: mutate row 1 col a (SAME col, DIFFERENT row!) -> row 0's a__prev MUST sync to 10!
      setA.get(1)!(20);
      runtime.flush();
      expect(logA).toEqual(["1:20"]);
      expect(logB).toEqual([]);
      logA.length = 0;

      // Round 3: mutate row 0 col b + row 2 col a -> row 0 MUST NOT ghost-trigger effectA!
      setB.get(0)!(99);
      setA.get(2)!(30);
      runtime.flush();
      expect(logA).toEqual(["2:30"]);
      expect(logB).toEqual(["0:99"]);
      logA.length = 0;
      logB.length = 0;

      // Round 4: mutate same row 2 col a twice across consecutive rounds
      setA.get(2)!(31);
      runtime.flush();
      expect(logA).toEqual(["2:31"]);
      logA.length = 0;

      setA.get(2)!(32);
      runtime.flush();
      expect(logA).toEqual(["2:32"]);
    });

    it("handles sparse single-row 2-pass local cascade (memo -> effect -> sink) without touching untouched rows", () => {
      const scoreUpdates: string[] = [];
      const setLikes = new Map<number, () => void>();
      const propWrites: Array<{ prop: string; val: any }> = [];

      const prevAdapter = runtime.setHostAdapter({
        createHost: () => ({ props: {} as Record<string, any> }),
        setHostProp: (h: any, k: string, v: any) => {
          h.props[k] = v;
          propWrites.push({ prop: k, val: v });
        },
        removeHost: () => {},
      });

      try {
        const mod = loadSource(`
          import { useState, useMemo, useEffect, useList, List, type i32 } from "levia-js";
          type RowInit = { idx: i32 };
          function Row(props: {
            idx: i32;
            onScore: (s: string) => void;
            onCap: (idx: number, fn: () => void) => void;
          }) {
            const [likes, setLikes] = useState<i32>(0);
            const [score, setScore] = useState<i32>(0);
            const doubled = useMemo<i32>(() => likes * 2);
            useEffect(() => {
              if (doubled > 0) setScore(doubled + 1);
            }, [doubled]);
            useEffect(() => {
              if (score > 0) props.onScore(props.idx + ":" + score);
            }, [score]);
            props.onCap(props.idx, () => { setLikes(likes + 1); });
            return <host likes={likes} score={score} />;
          }
          export function App(props: {
            onScore: (s: string) => void;
            onCap: (idx: number, fn: () => void) => void;
          }) {
            const rows = useList<RowInit>(Array.from({ length: 20 }, (_, i) => ({ idx: i })));
            return (
              <>
                <host kind="root" />
                <List of={rows}>
                  {(r) => <Row idx={r.idx} onScore={props.onScore} onCap={props.onCap} />}
                </List>
              </>
            );
          }
        `);

        mod.App({
          onScore: (s: string) => scoreUpdates.push(s),
          onCap: (idx: number, fn: () => void) => setLikes.set(idx, fn),
        });
        scoreUpdates.length = 0;
        propWrites.length = 0;

        // Mutate ONLY row 13
        setLikes.get(13)!();
        runtime.flush();
        expect(scoreUpdates).toEqual(["13:3"]);
        expect(propWrites).toEqual([
          { prop: "likes", val: 1 },
          { prop: "score", val: 3 },
        ]);
        scoreUpdates.length = 0;
        propWrites.length = 0;

        // Next round: mutate ONLY row 2
        setLikes.get(2)!();
        runtime.flush();
        expect(scoreUpdates).toEqual(["2:3"]);
        expect(propWrites).toEqual([
          { prop: "likes", val: 1 },
          { prop: "score", val: 3 },
        ]);
      } finally {
        runtime.setHostAdapter(prevAdapter);
      }
    });

    it("degrades seamlessly from sparse to full scan when dirty count exceeds 12.5% threshold and recovers to sparse next round", () => {
      const log: string[] = [];
      const bump = new Map<number, () => void>();

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type i32 } from "levia-js";
        type RowInit = { idx: i32 };
        function Row(props: { idx: i32; onLog: (s: string) => void; onCap: (idx: number, fn: () => void) => void }) {
          const [v, setV] = useState<i32>(0);
          useEffect(() => { if (v > 0) props.onLog(props.idx + "=" + v); }, [v]);
          props.onCap(props.idx, () => { setV(v + 1); });
          return <host v={v} />;
        }
        export function App(props: { onLog: (s: string) => void; onCap: (idx: number, fn: () => void) => void }) {
          const rows = useList<RowInit>(Array.from({ length: 32 }, (_, i) => ({ idx: i })));
          return (
            <>
              <host kind="root" />
              <List of={rows}>
                {(r) => <Row idx={r.idx} onLog={props.onLog} onCap={props.onCap} />}
              </List>
            </>
          );
        }
      `);

      mod.App({
        onLog: (s: string) => log.push(s),
        onCap: (idx: number, fn: () => void) => bump.set(idx, fn),
      });
      log.length = 0;

      // Round 1: exceed threshold (32 >>> 3 = 4; mutate 10 rows -> degrades to all=true)
      for (let i = 0; i < 10; i++) bump.get(i * 3)!();
      runtime.flush();
      expect(log.length).toBe(10);
      expect(log.sort()).toEqual(
        Array.from({ length: 10 }, (_, i) => `${i * 3}=1`).sort(),
      );
      log.length = 0;

      // Round 2: mutate only 1 row (recovers cleanly to sparse mode, zero ghosts from the 10 previous rows!)
      bump.get(7)!();
      runtime.flush();
      expect(log).toEqual(["7=1"]);
    });

    it("applies DBSP Join differential rule for mixed parent + local deps (sparse on local-only, full on parent change)", () => {
      const log: string[] = [];
      const bumpLocal = new Map<number, () => void>();

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type Reactive, type i32 } from "levia-js";
        type RowInit = { idx: i32 };
        function Row(props: {
          idx: i32;
          tick: Reactive<i32>;
          onLog: (s: string) => void;
          onCap: (idx: number, fn: () => void) => void;
        }) {
          const [local, setLocal] = useState<i32>(0);
          useEffect(() => {
            props.onLog(props.idx + ":" + props.tick + ":" + local);
          }, [props.tick, local]);
          props.onCap(props.idx, () => { setLocal(local + 1); });
          return <host sum={props.tick + local} />;
        }
        export function App(props: { onLog: (s: string) => void; onCap: (idx: number, fn: () => void) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const rows = useList<RowInit>([{ idx: 0 }, { idx: 1 }, { idx: 2 }]);
          return (
            <>
              <host onTick={() => { setTick(tick + 1); }} />
              <List of={rows}>
                {(r) => <Row idx={r.idx} tick={tick} onLog={props.onLog} onCap={props.onCap} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onLog: (s: string) => log.push(s),
        onCap: (idx: number, fn: () => void) => bumpLocal.set(idx, fn),
      });
      log.length = 0;

      // Local-only update on row 1 -> sparse path triggers ONLY row 1
      bumpLocal.get(1)!();
      runtime.flush();
      expect(log).toEqual(["1:0:1"]);
      log.length = 0;

      // Parent tick update -> full scan triggers ALL 3 rows
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["0:1:0", "1:1:1", "2:1:0"]);
      log.length = 0;

      // Simultaneous parent tick + row 2 local -> triggers ALL 3 rows ONCE each
      host.props.onTick();
      bumpLocal.get(2)!();
      runtime.flush();
      expect(log).toEqual(["0:2:0", "1:2:1", "2:2:1"]);
    });

    it("remains immune to Swap-Delete row index shift when tail row was sparsely mutated right before deletion", () => {
      const logA: string[] = [];
      const logB: string[] = [];
      const setA = new Map<number, (v: number) => void>();
      const setB = new Map<number, (v: number) => void>();

      const mod = loadSource(`
        import { useState, useEffect, useList, List, type i32 } from "levia-js";
        type RowInit = { idx: i32 };
        function Row(props: {
          idx: i32;
          onLogA: (s: string) => void;
          onLogB: (s: string) => void;
          onCap: (idx: number, fa: (v: number) => void, fb: (v: number) => void) => void;
        }) {
          const [a, setA] = useState<i32>(0);
          const [b, setB] = useState<i32>(0);
          useEffect(() => { if (a > 0) props.onLogA(props.idx + ":" + a); }, [a]);
          useEffect(() => { if (b > 0) props.onLogB(props.idx + ":" + b); }, [b]);
          props.onCap(
            props.idx,
            (v: number) => { setA(v); },
            (v: number) => { setB(v); },
          );
          return <host a={a} b={b} />;
        }
        export function App(props: {
          onLogA: (s: string) => void;
          onLogB: (s: string) => void;
          onCap: (idx: number, fa: (v: number) => void, fb: (v: number) => void) => void;
        }) {
          const rows = useList<RowInit>([{ idx: 0 }, { idx: 1 }, { idx: 2 }, { idx: 3 }, { idx: 4 }]);
          let id1 = 0;
          for (const it of rows) {
            if (it.idx === 1) id1 = it.id;
          }
          return (
            <>
              <host onDeleteRow1={() => { rows.remove(id1); }} />
              <List of={rows}>
                {(r) => <Row idx={r.idx} onLogA={props.onLogA} onLogB={props.onLogB} onCap={props.onCap} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onLogA: (s: string) => logA.push(s),
        onLogB: (s: string) => logB.push(s),
        onCap: (idx: number, fa: (v: number) => void, fb: (v: number) => void) => {
          setA.set(idx, fa);
          setB.set(idx, fb);
        },
      });
      logA.length = 0;
      logB.length = 0;

      // Mutate tail row (idx=4, row=4) AND delete row 1 in same flush!
      // Swap-Delete moves idx=4 from row 4 -> row 1 during compactTables.
      setA.get(4)!(77);
      host.props.onDeleteRow1();
      runtime.flush();
      expect(logA).toEqual(["4:77"]);
      logA.length = 0;

      // Next round: mutate row 0 col b AND row 2 col a -> relocated idx=4 MUST NOT ghost-trigger logA!
      setB.get(0)!(5);
      setA.get(2)!(88);
      runtime.flush();
      expect(logA).toEqual(["2:88"]);
      expect(logB).toEqual(["0:5"]);
    });

    it("propagates full-table parent-driven useMemo to downstream self-only effects and syncs prev cleanly", () => {
      const log: string[] = [];
      const setLocal = new Map<number, (v: number) => void>();

      const mod = loadSource(`
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";
        type RowInit = { idx: i32 };
        function Row(props: {
          idx: i32;
          tick: Reactive<i32>;
          onLog: (s: string) => void;
          onCap: (idx: number, fn: (v: number) => void) => void;
        }) {
          const [local, setLocal] = useState<i32>(0);
          const derived = useMemo<i32>(() => props.tick * 10 + props.idx);
          useEffect(() => {
            props.onLog("d:" + props.idx + "=" + derived);
          }, [derived]);
          useEffect(() => {
            if (local > 0) props.onLog("l:" + props.idx + "=" + local);
          }, [local]);
          props.onCap(props.idx, (v: number) => { setLocal(v); });
          return <host d={derived} l={local} />;
        }
        export function App(props: { onLog: (s: string) => void; onCap: (idx: number, fn: (v: number) => void) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const rows = useList<RowInit>([{ idx: 0 }, { idx: 1 }, { idx: 2 }]);
          return (
            <>
              <host onTick={() => { setTick(tick + 1); }} />
              <List of={rows}>
                {(r) => <Row idx={r.idx} tick={tick} onLog={props.onLog} onCap={props.onCap} />}
              </List>
            </>
          );
        }
      `);

      const host = mod.App({
        onLog: (s: string) => log.push(s),
        onCap: (idx: number, fn: (v: number) => void) => setLocal.set(idx, fn),
      });
      log.length = 0;

      // Parent tick changes -> derived recomputes for ALL 3 rows -> downstream self-only effect on [derived] MUST fire for all 3 rows!
      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["d:0=10", "d:1=11", "d:2=12"]);
      log.length = 0;

      // Next round: only row 1 local changes -> derived__prev MUST have synced for all 3 rows so derived effect does NOT refire!
      setLocal.get(1)!(5);
      runtime.flush();
      expect(log).toEqual(["l:1=5"]);
    });

    it("extracts multi-level ancestor row CSE (__pRow, __pRow1) in nested <List> tables", () => {
      const src = `
        import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

        type OuterItem = { gid: i32 };
        type InnerItem = { cid: i32 };

        function Cell(props: {
          cid: i32;
          tick: Reactive<i32>;
          scale: Reactive<i32>;
          onLog: (s: string) => void;
        }) {
          const val = useMemo<i32>(() => props.tick * props.scale + props.cid);
          useEffect(() => {
            props.onLog(props.cid + ":" + val);
          }, [val]);
          return <host val={val} />;
        }

        function Group(props: {
          gid: i32;
          tick: Reactive<i32>;
          scale: Reactive<i32>;
          onLog: (s: string) => void;
        }) {
          const cells = useList<InnerItem>([{ cid: 1 }, { cid: 2 }]);
          return (
            <List of={cells}>
              {(c) => (
                <Cell
                  cid={c.cid}
                  tick={props.tick}
                  scale={props.scale}
                  onLog={props.onLog}
                />
              )}
            </List>
          );
        }

        export function App(props: { onLog: (s: string) => void }) {
          const [tick, setTick] = useState<i32>(1);
          const [scale, setScale] = useState<i32>(10);
          const groups = useList<OuterItem>([{ gid: 1 }]);
          return (
            <>
              <host
                onTick={() => { setTick(tick + 1); }}
                onScale={() => { setScale(scale + 10); }}
              />
              <List of={groups}>
                {(g) => (
                  <Group
                    gid={g.gid}
                    tick={tick}
                    scale={scale}
                    onLog={props.onLog}
                  />
                )}
              </List>
            </>
          );
        }
      `;

      const { code } = compile(src);
      expect(code).toContain("__ancId_0");
      expect(code).toContain("const __aRow_0 = ");
      expect(code).not.toContain("const __pRow1 = ");

      const log: string[] = [];
      const mod = loadSource(src);
      const host = mod.App({ onLog: (s: string) => log.push(s) });
      expect(log).toEqual(["1:11", "2:12"]);
      log.length = 0;

      host.props.onTick();
      runtime.flush();
      expect(log).toEqual(["1:21", "2:22"]);
      log.length = 0;

      host.props.onScale();
      runtime.flush();
      expect(log).toEqual(["1:41", "2:42"]);
    });
  });
});
