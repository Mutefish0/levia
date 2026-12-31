import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import {
  createDefaultPartitionHeuristic,
  createDevPartitionHeuristic,
  type PartitionHeuristic,
} from "../partition.ts";
import { loadCompiled } from "./compiled-module.ts";

describe("Progressive Fiber-Tree Partitioning & Pluggable Heuristics", () => {
  it("keeps small fragment children merged into parent table (zero extra tables)", () => {
    const { code } = compile(
      `
      import { useState, useMemo, type Reactive, type i32 } from "levia-js";

      function FragA(props: { x: Reactive<i32> }) {
        const a = useMemo<i32>(() => props.x + 1);
        return <host a={a} />;
      }
      function FragB(props: { x: Reactive<i32> }) {
        const b = useMemo<i32>(() => props.x + 2);
        return <host b={b} />;
      }

      export function App() {
        const [x, setX] = useState<i32>(10);
        return (
          <host onInc={() => { setX(x + 1); }}>
            <FragA x={x} />
            <FragB x={x} />
          </host>
        );
      }
      `,
      "SmallFragments.tsx",
    );

    // Only 1 table (App_Table), zero synthetic partition tables
    expect(code.match(/createTable\(/g)?.length).toBe(1);
    expect(code).not.toContain("__part_");
  });

  it("extracts consecutive same-type siblings with differing static props into ONE shared table", () => {
    const src = `
      import { useState, useMemo, useEffect, type Reactive, type i32 } from "levia-js";

      function HeavyCard(props: { tag: i32; tick: Reactive<i32>; onLog: (tag: number, v: number) => void }) {
        const [local, setLocal] = useState<i32>(props.tag);
        const doubled = useMemo<i32>(() => local * 2 + props.tick);
        useEffect(() => {
          props.onLog(props.tag, doubled);
        }, [doubled]);
        return <host val={doubled} />;
      }

      export function App(props: { onLog: (tag: number, v: number) => void }) {
        const [tick, setTick] = useState<i32>(0);
        return (
          <host onTick={() => { setTick(tick + 1); }}>
            <HeavyCard tag={1} tick={tick} onLog={props.onLog} />
            <HeavyCard tag={2} tick={tick} onLog={props.onLog} />
            <HeavyCard tag={3} tick={tick} onLog={props.onLog} />
            <HeavyCard tag={4} tick={tick} onLog={props.onLog} />
          </host>
        );
      }
    `;

    // Use a low sharedGroupMinCols threshold so 4 HeavyCards (4*2=8 cols) trigger Principle 3 sharing
    const { code } = compile(src, "SharedSiblings.tsx", {
      partitionHeuristic: createDefaultPartitionHeuristic({
        maxCols: 1000,
        sharedGroupMinCols: 6,
        sharedGroupMinCount: 2,
      }),
    });

    // Must create 2 tables: App_Table + 1 shared HeavyCard table (NOT 4 separate tables!)
    expect(code.match(/createTable\(/g)?.length).toBe(2);
    expect(code).toContain("__part_0");

    const seen = new Map<number, number>();
    const mod = loadCompiled(code);
    const host = mod.App({ onLog: (tag: number, v: number) => seen.set(tag, v) });
    runtime.flush();
    expect(seen.get(1)).toBe(2);
    expect(seen.get(2)).toBe(4);
    expect(seen.get(3)).toBe(6);
    expect(seen.get(4)).toBe(8);

    seen.clear();
    host.props.onTick();
    runtime.flush();
    expect(seen.get(1)).toBe(3);
    expect(seen.get(2)).toBe(5);
    expect(seen.get(3)).toBe(7);
    expect(seen.get(4)).toBe(9);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("extracts a large single child when total columns exceed maxCols while keeping small siblings merged", () => {
    const src = `
      import { useState, useMemo, useEffect, type Reactive, type i32 } from "levia-js";

      function Tiny(props: { tick: Reactive<i32>; onLog: (s: string) => void }) {
        const t = useMemo<i32>(() => props.tick + 1);
        useEffect(() => {
          props.onLog("tiny:" + t);
        }, [t]);
        return <host />;
      }

      function BigSubtree(props: { tick: Reactive<i32>; onLog: (s: string) => void }) {
        const [a, setA] = useState<i32>(1);
        const [b, setB] = useState<i32>(2);
        const [c, setC] = useState<i32>(3);
        const d = useMemo<i32>(() => a + b + c + props.tick);
        useEffect(() => {
          props.onLog("big:" + d);
        }, [d]);
        return <host />;
      }

      export function App(props: { onLog: (s: string) => void }) {
        const [tick, setTick] = useState<i32>(0);
        return (
          <host onTick={() => { setTick(tick + 1); }}>
            <Tiny tick={tick} onLog={props.onLog} />
            <BigSubtree tick={tick} onLog={props.onLog} />
          </host>
        );
      }
    `;

    // App(1) + Tiny(1) + BigSubtree(4) = 6 > maxCols(3); fragmentCols(1) keeps Tiny merged and extracts BigSubtree!
    const { code } = compile(src, "LargeSingleChild.tsx", {
      partitionHeuristic: createDefaultPartitionHeuristic({
        maxCols: 3,
        fragmentCols: 1,
      }),
    });

    expect(code.match(/createTable\(/g)?.length).toBe(2);
    expect(code).toContain("__part_0");

    const logs: string[] = [];
    const mod = loadCompiled(code);
    const host = mod.App({ onLog: (s: string) => logs.push(s) });
    runtime.flush();
    expect(logs).toEqual(["tiny:1", "big:6"]);

    logs.length = 0;
    host.props.onTick();
    runtime.flush();
    expect(logs).toEqual(["tiny:2", "big:7"]);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("supports a fully custom pluggable PartitionHeuristic function", () => {
    const visitedSums: number[] = [];
    const customHeuristic: PartitionHeuristic = (tree) => {
      visitedSums.push(tree.root.sumCol);
      // Extract the second child of root if present and non-ref
      if (tree.root.componentName === "App" && tree.root.children.length === 2) {
        const second = tree.root.children[1];
        if (second.kind === "component") {
          return { extractions: [{ kind: "extract", parent: tree.root, child: second }] };
        }
      }
      return { extractions: [] };
    };

    const { code } = compile(
      `
      import { useState, useMemo, type Reactive, type i32 } from "levia-js";
      function ChildA(props: { x: Reactive<i32> }) {
        const v = useMemo<i32>(() => props.x + 1);
        return <host v={v} />;
      }
      function ChildB(props: { x: Reactive<i32> }) {
        const v = useMemo<i32>(() => props.x + 10);
        return <host v={v} />;
      }
      export function App() {
        const [x, setX] = useState<i32>(5);
        return (
          <host onInc={() => { setX(x + 1); }}>
            <ChildA x={x} />
            <ChildB x={x} />
          </host>
        );
      }
      `,
      "CustomHeuristic.tsx",
      { partitionHeuristic: customHeuristic },
    );

    // Visited root (sumCol = 1+1+1 = 3) and extracted ChildB (sumCol = 1)
    expect(visitedSums).toEqual([3, 1]);
    expect(code.match(/createTable\(/g)?.length).toBe(2);
  });

  it("compiles a 6-level x 6-way static tree (9,331 instances) with DEFAULT heuristic into compact code without stack overflow", () => {
    const src = `
      import { createContext, useContext, useState, useMemo, useEffect, type Reactive } from "levia-js";

      const TickCtx = createContext<{ tick: Reactive<number> }>();
      type Props = { value: Reactive<number>; onLeaf: (v: number) => void };

      function Layer6(props: Props) {
        const { tick } = useContext(TickCtx);
        const [local, setLocal] = useState<number>(0);
        useEffect(() => { if (tick > 0) setLocal(local + 1); }, [tick]);
        const value = useMemo<number>(() => props.value + local);
        useEffect(() => { props.onLeaf(value); }, [value]);
        return <host />;
      }
      function Layer5(props: Props) {
        const { tick } = useContext(TickCtx);
        const [local, setLocal] = useState<number>(0);
        useEffect(() => { if (tick > 0) setLocal(local + 1); }, [tick]);
        const value = useMemo<number>(() => props.value + local);
        return <><Layer6 value={value} onLeaf={props.onLeaf} /><Layer6 value={value} onLeaf={props.onLeaf} /><Layer6 value={value} onLeaf={props.onLeaf} /><Layer6 value={value} onLeaf={props.onLeaf} /><Layer6 value={value} onLeaf={props.onLeaf} /><Layer6 value={value} onLeaf={props.onLeaf} /></>;
      }
      function Layer4(props: Props) {
        const { tick } = useContext(TickCtx);
        const [local, setLocal] = useState<number>(0);
        useEffect(() => { if (tick > 0) setLocal(local + 1); }, [tick]);
        const value = useMemo<number>(() => props.value + local);
        return <><Layer5 value={value} onLeaf={props.onLeaf} /><Layer5 value={value} onLeaf={props.onLeaf} /><Layer5 value={value} onLeaf={props.onLeaf} /><Layer5 value={value} onLeaf={props.onLeaf} /><Layer5 value={value} onLeaf={props.onLeaf} /><Layer5 value={value} onLeaf={props.onLeaf} /></>;
      }
      function Layer3(props: Props) {
        const { tick } = useContext(TickCtx);
        const [local, setLocal] = useState<number>(0);
        useEffect(() => { if (tick > 0) setLocal(local + 1); }, [tick]);
        const value = useMemo<number>(() => props.value + local);
        return <><Layer4 value={value} onLeaf={props.onLeaf} /><Layer4 value={value} onLeaf={props.onLeaf} /><Layer4 value={value} onLeaf={props.onLeaf} /><Layer4 value={value} onLeaf={props.onLeaf} /><Layer4 value={value} onLeaf={props.onLeaf} /><Layer4 value={value} onLeaf={props.onLeaf} /></>;
      }
      function Layer2(props: Props) {
        const { tick } = useContext(TickCtx);
        const [local, setLocal] = useState<number>(0);
        useEffect(() => { if (tick > 0) setLocal(local + 1); }, [tick]);
        const value = useMemo<number>(() => props.value + local);
        return <><Layer3 value={value} onLeaf={props.onLeaf} /><Layer3 value={value} onLeaf={props.onLeaf} /><Layer3 value={value} onLeaf={props.onLeaf} /><Layer3 value={value} onLeaf={props.onLeaf} /><Layer3 value={value} onLeaf={props.onLeaf} /><Layer3 value={value} onLeaf={props.onLeaf} /></>;
      }
      function Layer1(props: Props) {
        const { tick } = useContext(TickCtx);
        const [local, setLocal] = useState<number>(0);
        useEffect(() => { if (tick > 0) setLocal(local + 1); }, [tick]);
        const value = useMemo<number>(() => props.value + local);
        return <><Layer2 value={value} onLeaf={props.onLeaf} /><Layer2 value={value} onLeaf={props.onLeaf} /><Layer2 value={value} onLeaf={props.onLeaf} /><Layer2 value={value} onLeaf={props.onLeaf} /><Layer2 value={value} onLeaf={props.onLeaf} /><Layer2 value={value} onLeaf={props.onLeaf} /></>;
      }

      export function App(props: { onLeaf: (v: number) => void }) {
        const [tick, setTick] = useState<number>(0);
        return (
          <host onTick={() => { setTick(tick + 1); }}>
            <TickCtx.Provider tick={tick}>
              <Layer1 value={tick} onLeaf={props.onLeaf} />
            </TickCtx.Provider>
          </host>
        );
      }
    `;

    // NO special flag needed! Default heuristic handles 6x6 tree out of the box!
    const { code } = compile(src, "SixBySix.tsx");
    // Compact output (well under 300 KB instead of 62.4 MB!)
    expect(code.length).toBeLessThan(300_000);
    expect(code).toContain("App_Table.count === 1");

    let lastLeaf = -1;
    const mod = loadCompiled(code);
    const host = mod.App({ onLeaf: (v: number) => { lastLeaf = v; } });
    runtime.flush();
    expect(lastLeaf).toBe(0);

    host.props.onTick();
    runtime.flush();
    // tick=1 + 6 layers each incremented local by 1 => 1 + 6 = 7
    expect(lastLeaf).toBe(7);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("materializes extracted/shared direct child components inside <List> into their own table", () => {
    const src = `
      import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      function ListCard(props: { label: i32; tick: Reactive<i32>; onLog: (label: number, v: number) => void }) {
        const [a, setA] = useState<i32>(props.label);
        const [b, setB] = useState<i32>(1);
        const total = useMemo<i32>(() => a + b + props.tick);
        useEffect(() => {
          props.onLog(props.label, total);
        }, [total]);
        return <host total={total} />;
      }

      export function App(props: { onLog: (label: number, v: number) => void }) {
        const [tick, setTick] = useState<i32>(0);
        const items = useList<{ label: i32 }>([{ label: 10 }, { label: 20 }]);
        return (
          <host
            onTick={() => { setTick(tick + 1); }}
            onAdd={(label: number) => { items.add({ label }); }}
          >
            <List of={items}>
              {(item) => (
                <ListCard label={item.label} tick={tick} onLog={props.onLog} />
              )}
            </List>
          </host>
        );
      }
    `;

    // Force extraction of ListCard directly inside <List>
    const res = compile(src, "ListDirectChildPartition.tsx", {
      partitionHeuristic: createDefaultPartitionHeuristic({
        maxCols: 2,
        fragmentCols: 0,
      }),
    });

    // Must create 3 tables: App_Table, List(items) table, and extracted ListCard table
    expect(res.code.match(/createTable\(/g)?.length).toBe(3);
    expect(res.tableManifest?.map((t) => t.stableTableKey)).toEqual([
      "App",
      "App/List(items)#0",
      "App/List(items)#0/ListCard#0",
    ]);

    const seen = new Map<number, number>();
    const mod = loadCompiled(res.code);
    const host = mod.App({ onLog: (label: number, v: number) => seen.set(label, v) });
    runtime.flush();
    expect(seen.get(10)).toBe(11);
    expect(seen.get(20)).toBe(21);

    // Reactive update from App reaches extracted ListCard inside <List>
    seen.clear();
    host.props.onTick();
    runtime.flush();
    expect(seen.get(10)).toBe(12);
    expect(seen.get(20)).toBe(22);

    // Dynamic list add creates new ListCard row in extracted table
    seen.clear();
    host.props.onAdd(30);
    runtime.flush();
    expect(seen.get(30)).toBe(32);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("produces identical runtime state, effects, and resource lifecycle across pure-inline (false), dev, and prod heuristics", () => {
    const src = `
      import {
        createContext,
        useContext,
        useState,
        useMemo,
        useEffect,
        useList,
        useResource,
        If,
        List,
        type Reactive,
        type i32,
        type bool,
      } from "levia-js";

      const ScaleCtx = createContext<{ scale: Reactive<i32> }>();

      function Cell(props: { base: i32; bonus: Reactive<i32>; log: (msg: string) => void }) {
        const { scale } = useContext(ScaleCtx);
        const val = useMemo<i32>(() => (props.base + props.bonus) * scale);
        useEffect(() => {
          props.log("cell:" + props.base + "=" + val);
        }, [val]);
        return <host val={val} />;
      }

      function Row(props: { base: i32; bonus: Reactive<i32>; log: (msg: string) => void }) {
        const [extra, setExtra] = useState<i32>(1);
        const combined = useMemo<i32>(() => props.bonus + extra);
        return <Cell base={props.base} bonus={combined} log={props.log} />;
      }

      function GuardedPanel(props: { tick: Reactive<i32>; log: (msg: string) => void }) {
        const { scale } = useContext(ScaleCtx);
        useResource(
          () => {
            props.log("res:create");
            return "panel-res";
          },
          (r) => {
            props.log("res:dispose:" + r);
          },
        );
        const v = useMemo<i32>(() => props.tick * scale);
        useEffect(() => {
          props.log("panel:" + v);
        }, [v]);
        return <host v={v} />;
      }

      function CounterBadge(props: { tag: i32; tick: Reactive<i32>; log: (msg: string) => void }) {
        const [local, setLocal] = useState<i32>(0);
        useEffect(() => {
          if (props.tick > 0) setLocal(local + 1);
        }, [props.tick]);
        const sum = useMemo<i32>(() => props.tag + props.tick + local);
        useEffect(() => {
          props.log("badge:" + props.tag + "=" + sum);
        }, [sum]);
        return <host sum={sum} />;
      }

      export function App(props: { log: (msg: string) => void }) {
        const [tick, setTick] = useState<i32>(0);
        const [scale, setScale] = useState<i32>(2);
        const [showPanel, setShowPanel] = useState<bool>(true);
        const items = useList<{ base: i32 }>([{ base: 10 }, { base: 20 }]);

        return (
          <host
            onTick={() => { setTick(tick + 1); }}
            onScale={(s: number) => { setScale(s); }}
            onTogglePanel={() => { setShowPanel(!showPanel); }}
            onAdd={(base: number) => { items.add({ base }); }}
          >
            <ScaleCtx.Provider scale={scale}>
              <CounterBadge tag={1} tick={tick} log={props.log} />
              <CounterBadge tag={2} tick={tick} log={props.log} />
              <If when={showPanel}>
                <GuardedPanel tick={tick} log={props.log} />
              </If>
              <List of={items}>
                {(item) => (
                  <Row base={item.base} bonus={tick} log={props.log} />
                )}
              </List>
            </ScaleCtx.Provider>
          </host>
        );
      }
    `;

    function runMode(heuristic: false | PartitionHeuristic | undefined) {
      const res = compile(src, "EquivalenceApp.tsx", {
        partitionHeuristic: heuristic,
      });
      const mod = loadCompiled(res.code);
      const trace: string[] = [];
      const snap = (label: string) => {
        trace.push(`--- ${label} ---`);
      };

      snap("mount");
      const host = mod.App({ log: (m: string) => trace.push(m) });
      runtime.flush();

      snap("tick1");
      host.props.onTick();
      runtime.flush();

      snap("scale3");
      host.props.onScale(3);
      runtime.flush();

      snap("hidePanel");
      host.props.onTogglePanel();
      runtime.flush();

      snap("showPanel");
      host.props.onTogglePanel();
      runtime.flush();

      snap("addRow30");
      host.props.onAdd(30);
      runtime.flush();

      snap("unmount");
      mod.App_unmount(0);
      runtime.flush();
      mod.App_dispose();

      return { trace, res };
    }

    const inlineRun = runMode(false);
    const prodRun = runMode(undefined);
    const devRun = runMode(createDevPartitionHeuristic());

    // Dev heuristic extracts CounterBadge (shared), GuardedPanel, List(items), Row, and Cell!
    expect(devRun.res.tableManifest?.map((t) => t.stableTableKey)).toEqual([
      "App",
      "App/CounterBadge#0",
      "App/GuardedPanel#0",
      "App/List(items)#0",
      "App/List(items)#0/Row#0",
      "App/List(items)#0/Row#0/Cell#0",
    ]);

    // All three modes must produce the EXACT same behavioral trace (including resource create/dispose!)
    expect(prodRun.trace).toEqual(inlineRun.trace);
    expect(devRun.trace).toEqual(inlineRun.trace);
  });

  it("preserves scalar, record, and list states across dev HMR hot reload even when siblings are inserted", () => {
    const v1Src = `
      import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      function Badge(props: { onReport: (v: number) => void }) {
        const [local, setLocal] = useState<i32>(0);
        const out = useMemo<i32>(() => local * 2);
        useEffect(() => { props.onReport(out); }, [out]);
        return <host kind="badge" out={out} onBump={() => setLocal((n) => n + 1)} />;
      }

      export function App(props: { onReport: (v: number) => void }) {
        const [count, setCount] = useState<i32>(0);
        const [pos, setPos] = useState<{ x: i32; y: i32 }>({ x: 1, y: 2 });
        const items = useList<{ v: i32 }>([{ v: 10 }]);
        return (
          <host
            kind="root"
            count={count}
            px={pos.x}
            onInc={() => setCount((c) => c + 1)}
            onMove={() => setPos((p) => ({ ...p, x: p.x + 8 }))}
            onAdd={(v: number) => items.add({ v })}
          >
            <Badge onReport={props.onReport} />
            <List of={items}>
              {(item) => <host kind="item" v={item.v} />}
            </List>
          </host>
        );
      }
    `;

    // v2 inserts an unrelated <Banner /> sibling before <Badge /> AND changes Badge's formula (local * 10)!
    const v2Src = `
      import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      function Banner() {
        const [open, setOpen] = useState<boolean>(true);
        return <host kind="banner" open={open} onToggle={() => setOpen(!open)} />;
      }

      function Badge(props: { onReport: (v: number) => void }) {
        const [local, setLocal] = useState<i32>(0);
        const out = useMemo<i32>(() => local * 10);
        useEffect(() => { props.onReport(out); }, [out]);
        return <host kind="badge" out={out} onBump={() => setLocal((n) => n + 1)} />;
      }

      export function App(props: { onReport: (v: number) => void }) {
        const [count, setCount] = useState<i32>(0);
        const [pos, setPos] = useState<{ x: i32; y: i32 }>({ x: 1, y: 2 });
        const items = useList<{ v: i32 }>([{ v: 10 }]);
        return (
          <host
            kind="root"
            count={count}
            px={pos.x}
            onInc={() => setCount((c) => c + 1)}
            onMove={() => setPos((p) => ({ ...p, x: p.x + 8 }))}
            onAdd={(v: number) => items.add({ v })}
          >
            <Banner />
            <Badge onReport={props.onReport} />
            <List of={items}>
              {(item) => <host kind="item" v={item.v} />}
            </List>
          </host>
        );
      }
    `;

    const v1Compiled = compile(v1Src, "HmrApp.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });
    const v2Compiled = compile(v2Src, "HmrApp.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });
    const prodCompiled = compile(v1Src, "HmrApp.tsx", { hmr: false });

    expect(v1Compiled.code).toContain("__levia_hmr_snapshot");
    expect(v1Compiled.code).toContain("import.meta.hot");
    expect(prodCompiled.code).not.toContain("__levia_hmr_snapshot");
    expect(prodCompiled.code).not.toContain("import.meta.hot");

    const v1 = loadCompiled(v1Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));
    const v2 = loadCompiled(v2Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));

    let lastBadgeOut = -1;
    let activeHost: any = null;
    const props = { onReport: (v: number) => { lastBadgeOut = v; } };

    const remount = (nextCode: () => unknown, beforeMount?: () => void) => {
      beforeMount?.();
      activeHost = runtime.runWithMountScope(nextCode, remount).result;
      runtime.flush();
    };

    // Initial mount of v1
    activeHost = runtime.runWithMountScope(() => v1.App(props), remount).result;
    runtime.flush();
    expect(activeHost.props.count).toBe(0);
    expect(lastBadgeOut).toBe(0);

    // Mutate state in v1: count -> 5, pos.x -> 9, items -> [10, 99], Badge.local -> 3
    for (let i = 0; i < 5; i++) activeHost.props.onInc();
    activeHost.props.onMove();
    activeHost.props.onAdd(99);
    const badgeVarV1 = v1Compiled.tableManifest!.find(
      (t) => t.stableTableKey === "App/Badge#0",
    )!.tableVar;
    const badgeTableV1 = v1[badgeVarV1];
    for (let i = 0; i < 3; i++) badgeTableV1.cols.c0_host0[0].props.onBump();
    runtime.flush();

    expect(activeHost.props.count).toBe(5);
    expect(activeHost.props.px).toBe(9);
    expect(lastBadgeOut).toBe(6); // 3 * 2 in v1

    // Trigger HMR reload v1 -> v2
    const snap = v1.__levia_hmr_snapshot();
    v2.__levia_hmr_apply(snap, [
      { props, remount, beforeMount: () => v1.App_dispose() },
    ]);

    // All state preserved AND v2's new Badge formula (3 * 10 = 30) ran immediately!
    expect(activeHost.props.count).toBe(5);
    expect(activeHost.props.px).toBe(9);
    expect(lastBadgeOut).toBe(30);
    expect(Array.from(v2.App_Table.cols.__list_items[0]).map((x: any) => x.v)).toEqual([10, 99]);

    v2.App_unmount(0);
    runtime.flush();
    v2.App_dispose();
  });
});
