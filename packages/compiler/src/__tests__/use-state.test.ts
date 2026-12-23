import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../project.ts";
import { loadSource } from "./compiled-module.ts";

describe("Levia useState<T>() — Zero-Closure Forwarding & On-Demand Cached Escape", () => {
  it("supports snapshot setValue(count + 1), incremental setValue((staged) => staged + 1), and allocates zero __setter_ column when non-escaping", () => {
    const src = `
      import { useState, useEffect, type i32 } from "levia-js";

      export function Counter() {
        const [count, setCount] = useState<i32>(10);
        const [constant] = useState<i32>(7);
        const [trigger, setTrigger] = useState<i32>(0);

        useEffect(() => {
          if (trigger > 0) {
            setCount(count + 1);
            setCount((staged) => staged + 5);
          }
        }, [trigger]);

        return (
          <host
            count={count}
            constant={constant}
            onOverwriteTwice={() => {
              setCount(count + 1);
              setCount(count + 1);
            }}
            onAccumulateTwice={() => {
              setCount((staged) => staged + 1);
              setCount((staged) => staged + 1);
            }}
            onArrowInc={() => setCount(count + 1)}
            onTrigger={() => setTrigger(trigger + 1)}
          />
        );
      }
    `;

    const compiled = compile(src, "Counter.tsx").code;
    expect(compiled).not.toContain("__setter_");

    const mod = loadSource(src);
    const host = mod.Counter();
    expect(host.props.count).toBe(10);
    expect(host.props.constant).toBe(7);

    // Two snapshot writes overwrite (10 + 1 = 11)
    host.props.onOverwriteTwice();
    runtime.flush();
    expect(host.props.count).toBe(11);

    // Two functional updaters accumulate on staged (11 + 1 + 1 = 13)
    host.props.onAccumulateTwice();
    runtime.flush();
    expect(host.props.count).toBe(13);

    // Expression-body arrow callback (13 + 1 = 14)
    host.props.onArrowInc();
    runtime.flush();
    expect(host.props.count).toBe(14);

    // Pipeline effect mixing snapshot write + staged updater (14 + 1 + 5 = 20)
    host.props.onTrigger();
    runtime.flush();
    expect(host.props.count).toBe(20);
  });

  it("forwards setters across multiple component levels (props + destructuring) with zero closure, zero IIFE, and zero __setter_ column", () => {
    const src = `
      import { useState, type StateSetter, type i32 } from "levia-js";

      function Leaf({ onSet }: { onSet: StateSetter<i32> }) {
        return (
          <host
            kind="leaf"
            onSetDirect={() => onSet(42)}
            onSetInc={() => onSet((s) => s + 3)}
          />
        );
      }

      function Mid(props: { onUpdate: StateSetter<i32> }) {
        return <Leaf onSet={props.onUpdate} />;
      }

      export function App() {
        const [count, setCount] = useState<i32>(1);
        return (
          <>
            <host kind="root" count={count} />
            <Mid onUpdate={setCount} />
          </>
        );
      }
    `;

    const compiled = compile(src, "Forward.tsx").code;
    expect(compiled).not.toContain("__setter_");
    expect(compiled).toContain("App_set_count(");
    expect(compiled).toContain("App_update_count(");

    const hosts: any[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost: (tag) => {
        const h = { tag, props: {} as Record<string, any> };
        hosts.push(h);
        return h;
      },
      setHostProp: (h, k, v) => {
        h.props[k] = v;
      },
      removeHost: () => {},
    });

    try {
      const mod = loadSource(src);
      mod.App();
      const rootHost = hosts.find((h) => h.props.kind === "root")!;
      const leafHost = hosts.find((h) => h.props.kind === "leaf")!;
      expect(rootHost.props.count).toBe(1);

      leafHost.props.onSetDirect();
      runtime.flush();
      expect(rootHost.props.count).toBe(42);

      leafHost.props.onSetInc();
      runtime.flush();
      expect(rootHost.props.count).toBe(45);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("forwards setters across <List> table boundaries and Context (whole-object + destructured) with zero __setter_ column", () => {
    const src = `
      import {
        createContext,
        useContext,
        useState,
        useList,
        List,
        type StateSetter,
        type i32,
      } from "levia-js";

      const CountCtx = createContext<{
        setTotal: StateSetter<i32>;
      }>();

      type Item = { delta: i32 };

      function RowItem(props: { delta: i32; onAdd: StateSetter<i32> }) {
        const ctx = useContext(CountCtx);
        const { setTotal } = useContext(CountCtx);
        return (
          <host
            kind="row"
            onViaProp={() => props.onAdd((s) => s + props.delta)}
            onViaCtxObj={() => ctx.setTotal((s) => s + 10)}
            onViaCtxDest={() => setTotal(0)}
          />
        );
      }

      export function App() {
        const [total, setTotal] = useState<i32>(0);
        const items = useList<Item>([{ delta: 2 }, { delta: 5 }]);
        return (
          <CountCtx.Provider setTotal={setTotal}>
            <host kind="root" total={total} />
            <List of={items}>
              {(item) => <RowItem delta={item.delta} onAdd={setTotal} />}
            </List>
          </CountCtx.Provider>
        );
      }
    `;

    const compiled = compile(src, "CrossTableSetter.tsx").code;
    expect(compiled).not.toContain("__setter_");

    const hosts: any[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost: (tag) => {
        const h = { tag, props: {} as Record<string, any> };
        hosts.push(h);
        return h;
      },
      setHostProp: (h, k, v) => {
        h.props[k] = v;
      },
      removeHost: () => {},
    });

    try {
      const mod = loadSource(src);
      mod.App();
      const root = hosts.find((h) => h.props.kind === "root")!;
      const rows = hosts.filter((h) => h.props.kind === "row");
      expect(rows).toHaveLength(2);
      expect(root.props.total).toBe(0);

      rows[0].props.onViaProp();
      rows[1].props.onViaProp();
      runtime.flush();
      expect(root.props.total).toBe(7);

      rows[0].props.onViaCtxObj();
      runtime.flush();
      expect(root.props.total).toBe(17);

      rows[1].props.onViaCtxDest();
      runtime.flush();
      expect(root.props.total).toBe(0);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("caches escaped setter in per-row __setter_ column with strict === identity across useResource create/dispose and host props", () => {
    const src = `
      import { useState, useResource, type i32 } from "levia-js";

      export function Listener(props: {
        bus: {
          add: (fn: (v: any) => void) => void;
          remove: (fn: (v: any) => void) => void;
        };
      }) {
        const [count, setCount] = useState<i32>(0);
        const saved = setCount;

        useResource(
          () => {
            props.bus.add(setCount);
          },
          () => {
            props.bus.remove(setCount);
          },
        );

        return <host count={count} fnA={saved} fnB={setCount} />;
      }
    `;

    const compiled = compile(src, "EscapedSetter.tsx").code;
    expect(compiled).toContain("__setter_count");

    const listeners = new Set<(v: any) => void>();
    const bus = {
      add: (fn: (v: any) => void) => listeners.add(fn),
      remove: (fn: (v: any) => void) => listeners.delete(fn),
    };

    const mod = loadSource(src);
    const host = mod.Listener({ bus });

    // Strict === reference identity across saved var, host prop, and bus registration
    expect(host.props.fnA).toBe(host.props.fnB);
    expect(listeners.size).toBe(1);
    expect(listeners.has(host.props.fnA)).toBe(true);

    // Works for both direct value and functional updater
    const registeredFn = [...listeners][0];
    registeredFn(10);
    runtime.flush();
    expect(host.props.count).toBe(10);

    registeredFn((s: number) => s + 5);
    runtime.flush();
    expect(host.props.count).toBe(15);

    // Unmount runs dispose -> bus.remove(setCount) removes the EXACT same reference!
    mod.Listener_unmount(0);
    runtime.flush();
    expect(listeners.size).toBe(0);

    // Stale escaped setter call after unmount is safely ignored by gen check
    registeredFn(999);
    runtime.flush();
    expect(host.props.count).toBe(15);
  });

  it("gives each <List> row its own stable escaped setter reference", () => {
    const src = `
      import { useState, useList, List, type i32 } from "levia-js";

      type Item = { init: i32 };

      function Row(props: { init: i32; onReg: (fn: any) => void }) {
        const [val, setVal] = useState<i32>(props.init);
        props.onReg(setVal);
        return <host kind="row" val={val} setter={setVal} />;
      }

      export function App(props: { onReg: (fn: any) => void }) {
        const list = useList<Item>([{ init: 1 }, { init: 100 }]);
        return (
          <List of={list}>
            {(item) => <Row init={item.init} onReg={props.onReg} />}
          </List>
        );
      }
    `;

    const registered: Array<(v: any) => void> = [];
    const hosts: any[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost: (tag) => {
        const h = { tag, props: {} as Record<string, any> };
        hosts.push(h);
        return h;
      },
      setHostProp: (h, k, v) => {
        h.props[k] = v;
      },
      removeHost: () => {},
    });

    try {
      const mod = loadSource(src);
      mod.App({ onReg: (fn: any) => registered.push(fn) });
      const rows = hosts.filter((h) => h.props.kind === "row");
      expect(rows).toHaveLength(2);
      expect(registered).toHaveLength(2);

      // Each row's setter is strictly identical to its own prop, and distinct from other rows
      expect(registered[0]).toBe(rows[0].props.setter);
      expect(registered[1]).toBe(rows[1].props.setter);
      expect(registered[0]).not.toBe(registered[1]);

      registered[0]((s: number) => s + 9);
      registered[1](200);
      runtime.flush();
      expect(rows[0].props.val).toBe(10);
      expect(rows[1].props.val).toBe(200);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("still rejects calling setters in useMemo, useResource dispose, or component init (directly or via helper)", () => {
    expect(() =>
      compile(`
        import { useState, useMemo, type i32 } from "levia-js";
        export function App() {
          const [count, setCount] = useState<i32>(0);
          const bump = () => setCount(count + 1);
          const bad = useMemo<i32>(() => { bump(); return count; });
          return <host v={bad} />;
        }
      `),
    ).toThrow(/useMemo "bad" cannot call "setCount\(\)"/);

    expect(() =>
      compile(`
        import { useState, useResource, type i32 } from "levia-js";
        export function App() {
          const [count, setCount] = useState<i32>(0);
          const reset = () => setCount(0);
          useResource(() => 1, () => { reset(); });
          return <host v={count} />;
        }
      `),
    ).toThrow(/useResource\(\) dispose cannot call "setCount\(\)"/);

    expect(() =>
      compile(`
        import { useState, type i32 } from "levia-js";
        export function App() {
          const [count, setCount] = useState<i32>(0);
          setCount(1);
          return <host v={count} />;
        }
      `),
    ).toThrow(/component initialization/);
  });
});
