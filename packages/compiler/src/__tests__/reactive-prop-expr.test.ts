import { describe, expect, it } from "vitest";
import { flush } from "levia-js";
import { compile, createDevPartitionHeuristic } from "../index.js";
import { loadCompiled } from "./compiled-module.js";

describe("Reactive<T> prop expressions", () => {
  it("supports scalar expressions on Reactive<T> props (number, string, bool) with downstream memo & effect", () => {
    const src = `
      import { useState, useMemo, useEffect, type Reactive, type i32, type bool } from "levia-js";

      function Child(props: {
        sum: Reactive<i32>;
        tag: Reactive<string>;
        isLarge: Reactive<bool>;
        onLog: (s: string) => void;
      }) {
        const doubled = useMemo<i32>(() => props.sum * 2);
        useEffect(() => {
          props.onLog(props.tag + ":" + doubled + ":" + props.isLarge);
        }, [props.sum, props.tag, props.isLarge]);
        return <host text={props.tag} />;
      }

      export function App(props: {
        onLog: (s: string) => void;
        onReady: (api: { setA: (v: number) => void; setB: (v: number) => void; setName: (s: string) => void }) => void;
      }) {
        const [a, setA] = useState<i32>(1);
        const [b, setB] = useState<i32>(2);
        const [name, setName] = useState<string>("hi");

        props.onReady({
          setA: (v: number) => setA(v),
          setB: (v: number) => setB(v),
          setName: (s: string) => setName(s),
        });

        return (
          <Child
            sum={a + b * 10}
            tag={name + "!"}
            isLarge={a + b > 5}
            onLog={props.onLog}
          />
        );
      }
    `;

    const logs: string[] = [];
    let api!: { setA: (v: number) => void; setB: (v: number) => void; setName: (s: string) => void };
    const { code } = compile(src, "PropExprBasic.tsx");
    const mod = loadCompiled(code);
    mod.App({
      onLog: (s: string) => logs.push(s),
      onReady: (a: typeof api) => { api = a; },
    });

    expect(logs).toEqual(["hi!:42:false"]);

    api.setA(5);
    flush();
    expect(logs).toEqual(["hi!:42:false", "hi!:50:true"]);

    api.setB(3);
    api.setName("yo");
    flush();
    expect(logs).toEqual(["hi!:42:false", "hi!:50:true", "yo!:70:true"]);

    mod.App_dispose();
  });

  it("supports Reactive<T> prop expressions inside <If> branches without computing while hidden", () => {
    const src = `
      import { useState, useEffect, type Reactive, type i32, type bool } from "levia-js";

      function Badge(props: { score: Reactive<i32>; onLog: (v: number) => void }) {
        useEffect(() => {
          props.onLog(props.score);
        }, [props.score]);
        return <host />;
      }

      export function App(props: {
        onLog: (v: number) => void;
        onReady: (api: { setShow: (v: boolean) => void; setA: (v: number) => void }) => void;
      }) {
        const [show, setShow] = useState<bool>(false);
        const [a, setA] = useState<i32>(1);

        props.onReady({
          setShow: (v: boolean) => setShow(v),
          setA: (v: number) => setA(v),
        });

        return (
          (show) && (<Badge score={a * 10 + 1} onLog={props.onLog} />)
        );
      }
    `;

    const logs: number[] = [];
    let api!: { setShow: (v: boolean) => void; setA: (v: number) => void };
    const { code } = compile(src, "PropExprIf.tsx");
    const mod = loadCompiled(code);
    mod.App({
      onLog: (v: number) => logs.push(v),
      onReady: (a: typeof api) => { api = a; },
    });

    // Hidden initially -> effect does not run
    expect(logs).toEqual([]);

    // Update while hidden -> still does not run
    api.setA(2);
    flush();
    expect(logs).toEqual([]);

    // Show -> mounts with latest a=2 => 21
    api.setShow(true);
    flush();
    expect(logs).toEqual([21]);

    // Update while shown -> reacts
    api.setA(4);
    flush();
    expect(logs).toEqual([21, 41]);

    // Hide & update -> does not run
    api.setShow(false);
    flush();
    api.setA(7);
    flush();
    expect(logs).toEqual([21, 41]);

    // Re-show -> mounts with latest a=7 => 71
    api.setShow(true);
    flush();
    expect(logs).toEqual([21, 41, 71]);

    mod.App_dispose();
  });

  it("supports Reactive<T> prop expressions inside <List> combining item fields, live index, and parent state", () => {
    const src = `
      import { useState, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      function Row(props: {
        id: number;
        score: Reactive<i32>;
        onLog: (msg: string) => void;
      }) {
        useEffect(() => {
          props.onLog(props.id + "=" + props.score);
        }, [props.score]);
        return <host />;
      }

      export function App(props: {
        onLog: (msg: string) => void;
        onReady: (api: {
          add: (base: number) => void;
          setOffset: (v: number) => void;
          swap: () => void;
          removeFirst: () => void;
        }) => void;
      }) {
        const rows = useList<{ base: i32 }>();
        const [offset, setOffset] = useState<i32>(10);

        props.onReady({
          add: (base: number) => { rows.add({ base }); },
          setOffset: (v: number) => setOffset(v),
          swap: () => { rows.swap(rows.at(0)!.id, rows.at(1)!.id); },
          removeFirst: () => { rows.remove(rows.at(0)!.id); },
        });

        return (
          <List of={rows}>
            {(item, index) => (
              <Row
                id={item.id}
                score={item.base + offset + index}
                onLog={props.onLog}
              />
            )}
          </List>
        );
      }
    `;

    const logs: string[] = [];
    let api!: {
      add: (base: number) => void;
      setOffset: (v: number) => void;
      swap: () => void;
      removeFirst: () => void;
    };
    const { code } = compile(src, "PropExprList.tsx");
    const mod = loadCompiled(code);
    mod.App({
      onLog: (m: string) => logs.push(m),
      onReady: (a: typeof api) => { api = a; },
    });

    api.add(100);
    api.add(200);
    flush();
    // row 1: 100 + 10 + 0 = 110; row 2: 200 + 10 + 1 = 211
    expect(logs).toEqual(["1=110", "2=211"]);

    logs.length = 0;
    api.setOffset(20);
    flush();
    // row 1: 100 + 20 + 0 = 120; row 2: 200 + 20 + 1 = 221
    expect(logs).toEqual(["1=120", "2=221"]);

    logs.length = 0;
    api.removeFirst();
    flush();
    // Verify no crash and subsequent offset update works for remaining row only
    logs.length = 0;
    api.setOffset(30);
    flush();
    expect(logs.length).toBe(1);
    expect(logs[0].startsWith("2=")).toBe(true);

    mod.App_dispose();
  });

  it("supports chained Reactive<T> prop expressions across multiple component levels and all 3 partition modes", () => {
    const src = `
      import { useState, useEffect, type Reactive, type i32 } from "levia-js";

      function Leaf(props: { finalVal: Reactive<i32>; onLog: (v: number) => void }) {
        useEffect(() => {
          props.onLog(props.finalVal);
        }, [props.finalVal]);
        return <host />;
      }

      function Mid(props: { midVal: Reactive<i32>; onLog: (v: number) => void }) {
        return <Leaf finalVal={props.midVal * 3} onLog={props.onLog} />;
      }

      export function App(props: {
        onLog: (v: number) => void;
        onReady: (setA: (v: number) => void) => void;
      }) {
        const [a, setA] = useState<i32>(2);
        props.onReady((v: number) => setA(v));
        return <Mid midVal={a + 1} onLog={props.onLog} />;
      }
    `;

    const runWithMode = (opts?: Parameters<typeof compile>[2]) => {
      const logs: number[] = [];
      let setA!: (v: number) => void;
      const { code } = compile(src, "PropExprChained.tsx", opts);
      const runnableCode = code.replace(/import\.meta\.hot/g, "undefined");
      const mod = loadCompiled(runnableCode);
      mod.App({
        onLog: (v: number) => logs.push(v),
        onReady: (fn: (v: number) => void) => { setA = fn; },
      });
      setA(5);
      flush();
      setA(10);
      flush();
      mod.App_dispose();
      return logs;
    };

    const expected = [9, 18, 33];
    expect(runWithMode()).toEqual(expected);
    expect(runWithMode({ partition: createDevPartitionHeuristic() })).toEqual(expected);
    expect(runWithMode({ partition: createDevPartitionHeuristic(), hmr: true })).toEqual(expected);
  });

  it("keeps plain (non-Reactive) props frozen at mount even when passed a reactive expression", () => {
    const src = `
      import { useState, useEffect, type Reactive, type i32 } from "levia-js";

      function Child(props: {
        initial: i32;
        live: Reactive<i32>;
        onLog: (s: string) => void;
      }) {
        useEffect(() => {
          props.onLog(props.initial + "/" + props.live);
        }, [props.live]);
        return <host />;
      }

      export function App(props: {
        onLog: (s: string) => void;
        onReady: (setA: (v: number) => void) => void;
      }) {
        const [a, setA] = useState<i32>(1);
        props.onReady((v: number) => setA(v));
        return <Child initial={a + 10} live={a + 10} onLog={props.onLog} />;
      }
    `;

    const logs: string[] = [];
    let setA!: (v: number) => void;
    const { code } = compile(src, "PropExprFrozenVsLive.tsx");
    const mod = loadCompiled(code);
    mod.App({
      onLog: (s: string) => logs.push(s),
      onReady: (fn: (v: number) => void) => { setA = fn; },
    });

    expect(logs).toEqual(["11/11"]);
    setA(5);
    flush();
    expect(logs).toEqual(["11/11", "11/15"]);
    mod.App_dispose();
  });

  it("supports object literal and function expressions on Reactive<Record> props (including inside <List> and dev partition)", () => {
    const src = `
      import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      type Pos = { x: i32; y: i32 };

      function makePos(a: number, b: number): Pos {
        return { x: a * 2, y: b + 5 };
      }

      function Point(props: {
        pos: Reactive<Pos>;
        onLog: (s: string) => void;
      }) {
        const sum = useMemo<i32>(() => props.pos.x + props.pos.y);
        useEffect(() => {
          props.onLog(props.pos.x + "," + props.pos.y + "=" + sum);
        }, [props.pos.x, props.pos.y]);
        return <host />;
      }

      export function App(props: {
        onLogA: (s: string) => void;
        onLogB: (s: string) => void;
        onLogRow: (s: string) => void;
        onReady: (api: { setA: (v: number) => void; setB: (v: number) => void; addRow: (dx: number) => void }) => void;
      }) {
        const [a, setA] = useState<i32>(1);
        const [b, setB] = useState<i32>(2);
        const rows = useList<{ dx: i32 }>();

        props.onReady({
          setA: (v: number) => setA(v),
          setB: (v: number) => setB(v),
          addRow: (dx: number) => { rows.add({ dx }); },
        });

        return (
          <div>
            <Point pos={{ x: a + 10, y: b * 3 }} onLog={props.onLogA} />
            <Point pos={makePos(a, b)} onLog={props.onLogB} />
            <List of={rows}>
              {(item) => (
                <Point pos={{ x: item.dx + a, y: b }} onLog={props.onLogRow} />
              )}
            </List>
          </div>
        );
      }
    `;

    const run = (opts?: Parameters<typeof compile>[2]) => {
      const logsA: string[] = [];
      const logsB: string[] = [];
      const logsRow: string[] = [];
      let api!: { setA: (v: number) => void; setB: (v: number) => void; addRow: (dx: number) => void };
      const { code } = compile(src, "PropExprRecord.tsx", opts);
      const mod = loadCompiled(code.replace(/import\.meta\.hot/g, "undefined"));
      mod.App({
        onLogA: (s: string) => logsA.push(s),
        onLogB: (s: string) => logsB.push(s),
        onLogRow: (s: string) => logsRow.push(s),
        onReady: (r: typeof api) => { api = r; },
      });

      api.addRow(100);
      flush();

      api.setA(4);
      flush();

      api.setB(10);
      flush();

      mod.App_dispose();
      return { logsA, logsB, logsRow };
    };

    const expected = {
      logsA: ["11,6=17", "14,6=20", "14,30=44"],
      logsB: ["2,7=9", "8,7=15", "8,15=23"],
      logsRow: ["101,2=103", "104,2=106", "104,10=114"],
    };
    expect(run()).toEqual(expected);
    expect(run({ partition: createDevPartitionHeuristic() })).toEqual(expected);
    expect(run({ partition: createDevPartitionHeuristic(), hmr: true })).toEqual(expected);
  });

  it("supports static literals on both scalar Reactive<T> and Reactive<Record> props, degrading to zero columns in prod while keeping slots in HMR", () => {
    const src = `
      import { useMemo, useEffect, type Reactive, type i32 } from "levia-js";
      type Pos = { x: i32; y: i32 };
      function Leaf(props: { count: Reactive<i32>; pos: Reactive<Pos>; onLog: (s: string) => void }) {
        const total = useMemo<i32>(() => props.count + props.pos.x + props.pos.y);
        useEffect(() => {
          props.onLog(props.count + ":" + props.pos.x + "," + props.pos.y + "=" + total);
        }, [props.count, props.pos.x, props.pos.y]);
        return <host count={props.count} x={props.pos.x} />;
      }
      function Mid(props: { count: Reactive<i32>; pos: Reactive<Pos>; onLog: (s: string) => void }) {
        return <Leaf count={props.count} pos={props.pos} onLog={props.onLog} />;
      }
      export function App(props: { onLog: (s: string) => void }) {
        return <Mid count={42} pos={{ x: 1, y: 2 }} onLog={props.onLog} />;
      }
    `;

    // Prod mode: degrades to zero __prop_ columns
    const prod = compile(src, "StaticLiteralReactivePropProd.tsx");
    expect(prod.code).not.toContain("__prop_");
    const prodLogs: string[] = [];
    const prodMod = loadCompiled(prod.code);
    prodMod.App({ onLog: (s: string) => prodLogs.push(s) });
    expect(prodLogs).toEqual(["42:1,2=45"]);
    prodMod.App_dispose();

    // HMR mode: keeps __prop_ column slots for uniform HMR schema
    const hmr = compile(src, "StaticLiteralReactivePropHmr.tsx", {
      partition: createDevPartitionHeuristic(),
      hmr: true,
    });
    expect(hmr.code).toContain("__prop_");
    const hmrLogs: string[] = [];
    const hmrMod = loadCompiled(hmr.code.replace(/import\.meta\.hot/g, "undefined"));
    hmrMod.App({ onLog: (s: string) => hmrLogs.push(s) });
    expect(hmrLogs).toEqual(["42:1,2=45"]);
    hmrMod.App_dispose();
  });

  it("degrades frozen <List> item fields passed to Reactive<T> props to zero extra __prop_ columns in prod", () => {
    const src = `
      import { useList, List, useEffect, type Reactive, type i32 } from "levia-js";
      function Row(props: { x: Reactive<i32>; onLog: (v: number) => void }) {
        useEffect(() => {
          props.onLog(props.x);
        }, [props.x]);
        return <host x={props.x} />;
      }
      export function App(props: { onLog: (v: number) => void }) {
        const list = useList<{ x: i32 }>([{ x: 7 }, { x: 9 }]);
        return <List of={list}>{(item) => <Row x={item.x} onLog={props.onLog} />}</List>;
      }
    `;
    const prod = compile(src, "ListItemDegradedProd.tsx");
    expect(prod.code).not.toContain("__prop_");
    const logs: number[] = [];
    const mod = loadCompiled(prod.code);
    mod.App({ onLog: (v: number) => logs.push(v) });
    expect(logs).toEqual([7, 9]);
    mod.App_dispose();
  });
});
