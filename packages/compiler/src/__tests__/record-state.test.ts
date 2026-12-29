import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../project.ts";
import { loadSource } from "./compiled-module.ts";

describe("Levia useState<Record>() — 1-Level Flat Record Columnar State", () => {
  it("compiles a 1-level record into 3 separate columns with fine-grained memo/effect reactivity and zero __rec_ allocation when non-escaping", () => {
    const src = `
      import { useState, useMemo, useEffect, type bool } from "levia-js";

      export function App(props: { log: string[] }) {
        const [pos, setPos] = useState<{ x: number; y: number; name: string }>({
          x: 1,
          y: 2,
          name: "alpha",
        });

        const doubleX = useMemo<number>(() => {
          props.log.push("memoX");
          return pos.x * 2;
        });

        useEffect(() => {
          props.log.push("effX:" + pos.x);
        }, [pos.x]);

        useEffect(() => {
          props.log.push("effAll:" + pos.x + "," + pos.y + "," + pos.name);
        }, [pos]);

        return (
          <host
            x={pos.x}
            y={pos.y}
            name={pos.name}
            doubleX={doubleX}
            onMoveX={() => setPos((prev) => ({ ...prev, x: prev.x + 10 }))}
            onRename={() => setPos((prev) => ({ ...prev, name: "beta" }))}
            onReplace={() => setPos({ x: 5, y: 6, name: "gamma" })}
            onSpreadSnapshot={() => setPos({ ...pos, y: 99 })}
            onSwapXY={() =>
              setPos((prev) => ({ x: prev.y, y: prev.x, name: prev.name }))
            }
          />
        );
      }
    `;

    const compiled = compile(src, "App.tsx").code;
    // Compiles into 3 separate base columns
    expect(compiled).toContain("pos__x");
    expect(compiled).toContain("pos__y");
    expect(compiled).toContain("pos__name");
    // No escaping read -> zero __rec_ cache column and zero _read_ helper
    expect(compiled).not.toContain("__rec_pos");
    expect(compiled).not.toContain("_read_pos");
    // Single-field functional spread lowers to scalar _update_pos__x
    expect(compiled).toContain("_update_pos__x(");
    // Literal full replace lowers to zero-alloc _set_rec_args_pos
    expect(compiled).toContain("_set_rec_args_pos(");

    const log: string[] = [];
    const mod = loadSource(src);
    const host = mod.App({ log });

    expect(host.props.x).toBe(1);
    expect(host.props.y).toBe(2);
    expect(host.props.name).toBe("alpha");
    expect(host.props.doubleX).toBe(2);
    expect(log).toEqual(["memoX", "effX:1", "effAll:1,2,alpha"]);

    // Updating only `name` must NOT recompute `doubleX` or re-run `effX`, only `effAll`
    log.length = 0;
    host.props.onRename();
    runtime.flush();
    expect(host.props.name).toBe("beta");
    expect(log).toEqual(["effAll:1,2,beta"]);

    // Updating `x` via functional spread triggers `memoX`, `effX`, and `effAll`
    log.length = 0;
    host.props.onMoveX();
    runtime.flush();
    expect(host.props.x).toBe(11);
    expect(host.props.doubleX).toBe(22);
    expect(log).toEqual(["memoX", "effX:11", "effAll:11,2,beta"]);

    // Full replacement
    log.length = 0;
    host.props.onReplace();
    runtime.flush();
    expect(host.props.x).toBe(5);
    expect(host.props.y).toBe(6);
    expect(host.props.name).toBe("gamma");
    expect(host.props.doubleX).toBe(10);
    expect(log).toEqual(["memoX", "effX:5", "effAll:5,6,gamma"]);

    // Snapshot spread `{ ...pos, y: 99 }` only changes `y`, so `memoX` and `effX` stay skipped
    log.length = 0;
    host.props.onSpreadSnapshot();
    runtime.flush();
    expect(host.props.y).toBe(99);
    expect(log).toEqual(["effAll:5,99,gamma"]);

    // Field swap `(prev) => ({ x: prev.y, y: prev.x, name: prev.name })` has no aliasing bug
    log.length = 0;
    host.props.onSwapXY();
    runtime.flush();
    expect(host.props.x).toBe(99);
    expect(host.props.y).toBe(5);
    expect(host.props.name).toBe("gamma");
  });

  it("lazily syncs a reusable plain object on whole-object escape (zero temp alloc, plain object, works in <List> after swap/remove)", () => {
    const src = `
      import { useState, useList, List, type i32, type bool } from "levia-js";

      type Point = { x: i32; y: i32; active: bool };

      function Item(props: {
        initX: i32;
        onInspect: (p: Point) => void;
      }) {
        const [pt, setPt] = useState<Point>({
          x: props.initX,
          y: 0,
          active: false,
        });

        return (
          <host
            x={pt.x}
            onBump={() =>
              setPt((prev) => ({
                ...prev,
                x: prev.x + 1,
                active: true,
              }))
            }
            onRead={() => props.onInspect(pt)}
          />
        );
      }

      export function App(props: { onInspect: (p: Point) => void }) {
        const items = useList<{ initX: i32 }>([
          { initX: 10 },
          { initX: 20 },
        ]);

        return (
          <host
            onRemoveFirst={() => {
              const first = items.at(0);
              if (first) items.remove(first.id);
            }}
          >
            <List of={items}>
              {(item) => <Item initX={item.initX} onInspect={props.onInspect} />}
            </List>
          </host>
        );
      }
    `;

    const compiled = compile(src, "EscapeList.tsx").code;
    // Escaped record allocates __rec_ column and _read_ lazy-sync helper
    expect(compiled).toContain("__rec_");
    expect(compiled).toContain("_read_");

    const inspected: any[] = [];
    const createdHosts: any[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost(tag) {
        const h = { tag, props: {} as Record<string, any> };
        createdHosts.push(h);
        return h;
      },
      setHostProp(h: any, k: string, v: any) {
        h.props[k] = v;
      },
      removeHost() {},
      swapHosts() {},
    });

    try {
      const mod = loadSource(src);
      const root = mod.App({
        onInspect: (p: any) => inspected.push(p),
      });

      const itemHosts = createdHosts.filter((h) => typeof h.props.onRead === "function");
      expect(itemHosts.length).toBe(2);
      const item1 = itemHosts[1];

      item1.props.onRead();
      expect(inspected.length).toBe(1);
      const firstRef = inspected[0];
      // Plain object (not a getter object!)
      expect(Object.getOwnPropertyDescriptor(firstRef, "x")?.get).toBeUndefined();
      expect(firstRef).toEqual({ x: 20, y: 0, active: false });

      // Mutate item1 and remove item0 (causing dense swap-remove so item1 moves to row 0!)
      item1.props.onBump();
      root.props.onRemoveFirst();
      runtime.flush();

      item1.props.onRead();
      expect(inspected.length).toBe(2);
      const secondRef = inspected[1];
      // Exact same cached plain object reference reused (zero GC allocation!)
      expect(secondRef).toBe(firstRef);
      expect(secondRef).toEqual({ x: 21, y: 0, active: true });
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("supports pipeline (useEffect) record writes including swap, spread, and general object expressions", () => {
    const src = `
      import { useState, useEffect, type i32 } from "levia-js";

      interface Vec {
        x: i32;
        y: i32;
      }

      export function PipelineVec() {
        const [trigger, setTrigger] = useState<i32>(0);
        const [vec, setVec] = useState<Vec>({ x: 3, y: 7 });

        useEffect(() => {
          if (trigger === 1) {
            setVec((prev) => ({ x: prev.y, y: prev.x }));
          } else if (trigger === 2) {
            setVec((prev) => ({ ...prev, x: prev.x + 100 }));
          } else if (trigger === 3) {
            const nextObj = { x: 42, y: 84 };
            setVec(nextObj);
          }
        }, [trigger]);

        return (
          <host
            x={vec.x}
            y={vec.y}
            onStep={(n: number) => setTrigger(n)}
          />
        );
      }
    `;

    const mod = loadSource(src);
    const host = mod.PipelineVec();
    expect(host.props.x).toBe(3);
    expect(host.props.y).toBe(7);

    host.props.onStep(1);
    runtime.flush();
    expect(host.props.x).toBe(7);
    expect(host.props.y).toBe(3);

    host.props.onStep(2);
    runtime.flush();
    expect(host.props.x).toBe(107);
    expect(host.props.y).toBe(3);

    host.props.onStep(3);
    runtime.flush();
    expect(host.props.x).toBe(42);
    expect(host.props.y).toBe(84);
  });

  it("forwards Reactive<Record>, record fields (pos.x -> Reactive<number>), and record setters across child components and Context with zero allocation", () => {
    const src = `
      import {
        createContext,
        useContext,
        useState,
        useEffect,
        type Reactive,
        type StateSetter,
      } from "levia-js";

      type Pos = { x: number; y: number; name: string };

      const PosCtx = createContext<{
        pos: Reactive<Pos>;
        setPos: StateSetter<Pos>;
      }>();

      function Leaf(props: {
        pos: Reactive<Pos>;
        onlyX: Reactive<number>;
        log: string[];
      }) {
        const { pos: ctxPos, setPos } = useContext(PosCtx);

        useEffect(() => {
          props.log.push("leafX:" + props.pos.x);
        }, [props.pos.x]);

        useEffect(() => {
          props.log.push("ctxAll:" + ctxPos.name);
        }, [ctxPos]);

        return (
          <host
            px={props.pos.x}
            onlyX={props.onlyX}
            cname={ctxPos.name}
            onBumpFromLeaf={() =>
              setPos((prev) => ({ ...prev, x: prev.x + 5, name: "leaf" }))
            }
          />
        );
      }

      export function App(props: { log: string[] }) {
        const [pos, setPos] = useState<Pos>({ x: 1, y: 2, name: "init" });

        return (
          <PosCtx.Provider pos={pos} setPos={setPos}>
            <Leaf pos={pos} onlyX={pos.x} log={props.log} />
          </PosCtx.Provider>
        );
      }
    `;

    const compiled = compile(src, "ForwardRecord.tsx").code;
    expect(compiled).not.toContain("__rec_");
    expect(compiled).not.toContain("__setter_");

    const log: string[] = [];
    const mod = loadSource(src);
    const host = mod.App({ log });

    expect(host.props.px).toBe(1);
    expect(host.props.onlyX).toBe(1);
    expect(host.props.cname).toBe("init");
    expect(log).toEqual(["leafX:1", "ctxAll:init"]);

    log.length = 0;
    host.props.onBumpFromLeaf();
    runtime.flush();
    expect(host.props.px).toBe(6);
    expect(host.props.onlyX).toBe(6);
    expect(host.props.cname).toBe("leaf");
    expect(log).toEqual(["leafX:6", "ctxAll:leaf"]);
  });

  it("rejects 2-level nested objects, empty objects, arrays, partial updates, and direct field mutation", () => {
    // 2-level nested object
    expect(() =>
      compile(
        `
        import { useState } from "levia-js";
        export function BadNested() {
          const [s, setS] = useState<{ a: { b: number } }>({ a: { b: 1 } });
          return <host v={s.a} />;
        }
        `,
        "BadNested.tsx",
      ),
    ).toThrow(/2-level nested objects\/arrays are not supported/i);

    // Empty object
    expect(() =>
      compile(
        `
        import { useState } from "levia-js";
        export function BadEmpty() {
          const [s, setS] = useState<{}>({});
          return <host />;
        }
        `,
        "BadEmpty.tsx",
      ),
    ).toThrow(/at least 1 field/i);

    // Array
    expect(() =>
      compile(
        `
        import { useState } from "levia-js";
        export function BadArray() {
          const [s, setS] = useState<number[]>([1, 2]);
          return <host />;
        }
        `,
        "BadArray.tsx",
      ),
    ).toThrow(/Unsupported type/i);

    // Partial update forbidden
    expect(() =>
      compile(
        `
        import { useState } from "levia-js";
        export function BadPartial() {
          const [pos, setPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
          return <host onClick={() => setPos({ x: 1 })} />;
        }
        `,
        "BadPartial.tsx",
      ),
    ).toThrow(/partial updates are not supported/i);

    // Direct field mutation forbidden
    expect(() =>
      compile(
        `
        import { useState } from "levia-js";
        export function BadMutate() {
          const [pos, setPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
          return <host onClick={() => { pos.x = 5; }} />;
        }
        `,
        "BadMutate.tsx",
      ),
    ).toThrow(/Cannot assign directly to reactive record field "pos\.x"/i);
  });

  it("supports 1-level record useMemo (zero-alloc literal path, block body, fine-grained downstream isolation, lazy-sync escape, and child forwarding)", () => {
    const src = `
      import { useState, useMemo, useEffect, type Reactive, type i32 } from "levia-js";

      type Bounds = { width: i32; height: i32; area: i32 };

      function Summary(props: {
        bounds: Reactive<Bounds>;
        area: Reactive<i32>;
        onInspect: (b: Bounds) => void;
      }) {
        return (
          <host
            w={props.bounds.width}
            h={props.bounds.height}
            area={props.area}
            onRead={() => props.onInspect(props.bounds)}
          />
        );
      }

      export function App(props: { log: string[]; onInspect: (b: Bounds) => void }) {
        const [x, setX] = useState<i32>(3);
        const [y, setY] = useState<i32>(4);

        // Zero-alloc object literal record memo
        const scaled = useMemo<{ sx: i32; sy: i32 }>(() => ({
          sx: x * 2,
          sy: y * 2,
        }));

        // Block-body record memo with shared intermediate computation
        const bounds = useMemo<Bounds>(() => {
          props.log.push("calcBounds");
          const w = scaled.sx;
          const h = scaled.sy;
          return { width: w, height: h, area: w * h };
        });

        useEffect(() => {
          props.log.push("width:" + bounds.width);
        }, [bounds.width]);

        useEffect(() => {
          props.log.push("allBounds:" + bounds.width + "x" + bounds.height + "=" + bounds.area);
        }, [bounds]);

        return (
          <host
            sx={scaled.sx}
            sy={scaled.sy}
            onSetX={(v: number) => setX(v)}
            onSetY={(v: number) => setY(v)}
          >
            <Summary bounds={bounds} area={bounds.area} onInspect={props.onInspect} />
          </host>
        );
      }
    `;

    const compiled = compile(src, "RecordMemo.tsx").code;
    // `scaled` never escapes -> zero __rec_scaled column & zero setter helpers
    expect(compiled).not.toContain("__rec_scaled");
    expect(compiled).not.toContain("_set_rec_scaled");
    expect(compiled).not.toContain("_set_rec_bounds");
    // `bounds` escapes via props.onInspect -> lazy-sync __rec_bounds + _read_bounds
    expect(compiled).toContain("__rec_bounds");
    expect(compiled).toContain("_read_bounds");

    const log: string[] = [];
    const inspected: any[] = [];
    const createdHosts: any[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost(tag) {
        const h = { tag, props: {} as Record<string, any> };
        createdHosts.push(h);
        return h;
      },
      setHostProp(h: any, k: string, v: any) {
        h.props[k] = v;
      },
      removeHost() {},
      swapHosts() {},
    });

    try {
      const mod = loadSource(src);
      const root = mod.App({
        log,
        onInspect: (b: any) => inspected.push(b),
      });
      const summary = createdHosts.find((h) => typeof h.props.onRead === "function");

      expect(root.props.sx).toBe(6);
      expect(root.props.sy).toBe(8);
      expect(summary.props.w).toBe(6);
      expect(summary.props.h).toBe(8);
      expect(summary.props.area).toBe(48);
      expect(log).toEqual(["calcBounds", "width:6", "allBounds:6x8=48"]);

      // Escaped read returns reusable plain object
      summary.props.onRead();
      const firstRef = inspected[0];
      expect(Object.getOwnPropertyDescriptor(firstRef, "width")?.get).toBeUndefined();
      expect(firstRef).toEqual({ width: 6, height: 8, area: 48 });

      // Changing ONLY `y` recomputes `bounds` once, updates `height` & `area`,
      // and MUST NOT trigger `useEffect(..., [bounds.width])` since `width` stayed 6!
      log.length = 0;
      root.props.onSetY(5);
      runtime.flush();
      expect(summary.props.w).toBe(6);
      expect(summary.props.h).toBe(10);
      expect(summary.props.area).toBe(60);
      expect(log).toEqual(["calcBounds", "allBounds:6x10=60"]);

      // Lazy-sync reuses exact same plain object reference with fresh values
      summary.props.onRead();
      expect(inspected[1]).toBe(firstRef);
      expect(inspected[1]).toEqual({ width: 6, height: 10, area: 60 });

      // Changing `x` updates `width` & `area` and fires both effects
      log.length = 0;
      root.props.onSetX(4);
      runtime.flush();
      expect(summary.props.w).toBe(8);
      expect(summary.props.area).toBe(80);
      expect(log).toEqual(["calcBounds", "width:8", "allBounds:8x10=80"]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("rejects 2-level nested objects, empty objects, arrays, and direct mutation on record useMemo", () => {
    expect(() =>
      compile(
        `
        import { useMemo } from "levia-js";
        export function BadNestedMemo() {
          const m = useMemo<{ a: { b: number } }>(() => ({ a: { b: 1 } }));
          return <host v={m.a} />;
        }
        `,
        "BadNestedMemo.tsx",
      ),
    ).toThrow(/2-level nested objects\/arrays are not supported/i);

    expect(() =>
      compile(
        `
        import { useMemo } from "levia-js";
        export function BadEmptyMemo() {
          const m = useMemo<{}>(() => ({}));
          return <host />;
        }
        `,
        "BadEmptyMemo.tsx",
      ),
    ).toThrow(/at least 1 field/i);

    expect(() =>
      compile(
        `
        import { useMemo } from "levia-js";
        export function BadArrayMemo() {
          const m = useMemo<number[]>(() => [1, 2]);
          return <host />;
        }
        `,
        "BadArrayMemo.tsx",
      ),
    ).toThrow(/Unsupported type/i);
  });
});
