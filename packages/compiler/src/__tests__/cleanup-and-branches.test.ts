import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { loadSource } from "./compiled-module.ts";

describe("Levia Design 4.3: useResource lifecycle, LIFO disposal & readonly rules", () => {
  it("skips hooks on unmount round, removes Host before running dispose once, and reads current columns", () => {
    const events: string[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, unknown>, removed: false }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
      },
      removeHost: (h) => {
        h.removed = true;
        events.push("removeHost");
      },
    });

    try {
      const mod = loadSource(`
        import { useState, useMemo, useEffect, useResource, type i32 } from "levia-js";

        export function Panel(props: { log: (msg: string) => void }) {
          const [count, setCount] = useState<i32>(0);
          const doubled = useMemo<i32>(() => count * 2);

          useEffect(() => {
            props.log("effect:" + count + ":" + doubled);
          }, [count]);

          useResource(
            () => {},
            () => {
              props.log("cleanup:" + count + ":" + doubled);
            },
          );

          return <host value={doubled} onInc={() => { setCount(count + 1); }} />;
        }
      `);

      const host = mod.Panel({ log: (msg: string) => events.push(msg) });
      expect(events).toEqual(["effect:0:0"]);
      expect(host.props.value).toBe(0);

      // Same round: stage count 0 -> 1 AND unmount entity 0
      host.props.onInc();
      mod.Panel_unmount(0);
      runtime.flush();

      // Hooks (memo & effect) skipped on unmount round;
      // Host removed first, then dispose reads committed atomic (1) and last computed memo (0)
      expect(events).toEqual(["effect:0:0", "removeHost", "cleanup:1:0"]);
      expect(host.removed).toBe(true);
      expect(mod.Panel_Table.count).toBe(0);

      // Subsequent flushes must not re-run dispose
      runtime.flush();
      expect(events).toEqual(["effect:0:0", "removeHost", "cleanup:1:0"]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("supports typed resource handles, LIFO disposal order, direct fn refs, and null/undefined handles", () => {
    const events: string[] = [];
    const mod = loadSource(`
      import { useState, useEffect, useResource, type i32 } from "levia-js";

      export function GlCanvas(props: {
        log: (msg: string) => void;
        release: (tag: string) => void;
      }) {
        const [tick, setTick] = useState<i32>(0);

        const gl = useResource(
          () => {
            props.log("create:gl");
            return { tag: "GL" };
          },
          (gl) => {
            props.log("dispose:" + gl.tag);
          },
        );

        const vbo = useResource(
          () => {
            props.log("create:vbo@" + gl.tag);
            return "VBO";
          },
          props.release,
        );

        useResource(
          () => {
            props.log("create:nullable");
            return null;
          },
          (val) => {
            props.log("dispose:nullable=" + String(val));
          },
        );

        useEffect(() => {
          props.log("draw:" + gl.tag + "+" + vbo + ":" + tick);
        }, [tick]);

        return <host onTick={() => { setTick(tick + 1); }} />;
      }
    `);

    const host = mod.GlCanvas({
      log: (msg: string) => events.push(msg),
      release: (tag: string) => events.push("release:" + tag),
    });
    expect(events).toEqual([
      "create:gl",
      "create:vbo@GL",
      "create:nullable",
      "draw:GL+VBO:0",
    ]);

    events.length = 0;
    host.props.onTick();
    runtime.flush();
    expect(events).toEqual(["draw:GL+VBO:1"]);

    // Unmount disposes resources in strict LIFO order (nullable -> vbo -> gl)
    events.length = 0;
    mod.GlCanvas_unmount(0);
    runtime.flush();
    expect(events).toEqual([
      "dispose:nullable=null",
      "release:VBO",
      "dispose:GL",
    ]);
  });

  it("disposes <If> branch resources in LIFO order on branch exit", () => {
    const events: string[] = [];
    const mod = loadSource(`
      import { useState, useResource, type bool } from "levia-js";

      function Sub(props: { log: (msg: string) => void }) {
        const a = useResource(() => "A", (res) => props.log("dispose:" + res));
        const b = useResource(() => a + "+B", (res) => props.log("dispose:" + res));
        void b;
        return <host kind="sub" />;
      }

      export function App(props: { log: (msg: string) => void }) {
        const [show, setShow] = useState<bool>(true);
        return (
          <>
            <host onHide={() => { setShow(false); }} />
            {(show) && (<Sub log={props.log} />)}
          </>
        );
      }
    `);

    const root = mod.App({ log: (msg: string) => events.push(msg) });
    root.props.onHide();
    runtime.flush();
    expect(events).toEqual(["dispose:A+B", "dispose:A"]);
  });

  it("rejects direct and indirect .next / .update / list mutations inside useResource dispose and outer mutable let capture", () => {
    expect(() =>
      compile(
        `
        import { useState, useResource, type i32 } from "levia-js";
        export function BadDirect() {
          const [x, setX] = useState<i32>(0);
          useResource(() => 0, () => { setX(1); });
          return <host x={x} />;
        }
        `,
        "BadDirect.tsx",
      ),
    ).toThrow(/useResource|dispose|\.next/);

    expect(() =>
      compile(
        `
        import { useState, useResource, type i32 } from "levia-js";
        export function BadIndirect() {
          const [x, setX] = useState<i32>(0);
          function mutate() { setX(1); }
          useResource(() => 0, () => { mutate(); });
          return <host x={x} />;
        }
        `,
        "BadIndirect.tsx",
      ),
    ).toThrow(/useResource|dispose|\.next/);

    expect(() =>
      compile(
        `
        import { useList, useResource, type i32 } from "levia-js";
        type Item = { v: i32 };
        export function BadListDispose() {
          const items = useList<Item>();
          function clearAll() { items.clear(); }
          useResource(() => 0, () => { clearAll(); });
          return <host />;
        }
        `,
        "BadListDispose.tsx",
      ),
    ).toThrow(/useResource|clear/);

    expect(() =>
      compile(
        `
        import { useResource } from "levia-js";
        export function BadMutableLet() {
          let rafId = 0;
          useResource(
            () => {
              rafId = 1;
              return rafId;
            },
            () => {},
          );
          return <host />;
        }
        `,
        "BadMutableLet.tsx",
      ),
    ).toThrow(/mutable local/);

    expect(() =>
      compile(
        `
        import { useResource } from "levia-js";
        export function MissingDispose() {
          useResource(() => 1);
          return <host />;
        }
        `,
        "MissingDispose.tsx",
      ),
    ).toThrow(/2 arguments/);
  });
});

describe("Levia Design 3.3: Nested <If> Branch Generational Isolation", () => {
  it("invalidates inner branch callbacks when inner exits OR when outer exits while inner condition stays true", () => {
    const mod = loadSource(`
      import { useState, type bool, type i32 } from "levia-js";

      export function Nested() {
        const [showA, setShowA] = useState<bool>(true);
        const [showB, setShowB] = useState<bool>(true);
        const [val, setVal] = useState<i32>(0);
        const [sib, setSib] = useState<i32>(0);

        return (
          <>
            <host
              kind="root"
              val={val}
              sib={sib}
              onToggleA={() => { setShowA(!showA); }}
              onToggleB={() => { setShowB(!showB); }}
              onSibInc={() => { setSib(sib + 1); }}
            />
            {showA && (showB && <host kind="B" val={val} onWrite={(n: number) => { setVal(n); }} />)}
          </>
        );
      }
    `);

    const root = mod.Nested();
    const arch = mod.Nested_Table;

    // Initial mount: A=true, B=true -> host1 is mounted
    const staleWrite1 = arch.cols.host1[0].props.onWrite as (n: number) => void;
    staleWrite1(10);
    runtime.flush();
    expect(root.props.val).toBe(10);

    // Case 1: Inner B exits while A stays true -> gen_B increments
    root.props.onToggleB();
    runtime.flush();
    expect(arch.cols.host1[0]).toBeNull();

    // Remount B: old callback from first mount must be silently dropped
    root.props.onToggleB();
    runtime.flush();
    expect(arch.cols.host1[0]).not.toBeNull();
    staleWrite1(999);
    runtime.flush();
    expect(root.props.val).toBe(10);

    // New B callback works normally
    const staleWrite2 = arch.cols.host1[0].props.onWrite as (n: number) => void;
    staleWrite2(20);
    runtime.flush();
    expect(root.props.val).toBe(20);

    // Case 2: Outer A exits while B's condition (showB) is STILL true!
    // Both A and B must exit and increment their own generations
    root.props.onToggleA();
    runtime.flush();
    expect(arch.cols.host1[0]).toBeNull();

    // Remount A (B mounts again because showB is still true)
    root.props.onToggleA();
    runtime.flush();
    expect(arch.cols.host1[0]).not.toBeNull();

    // Old callback from before A exited must be dropped
    staleWrite2(888);
    runtime.flush();
    expect(root.props.val).toBe(20);

    // Fresh callback and sibling/root callback both work
    arch.cols.host1[0].props.onWrite(30);
    root.props.onSibInc();
    runtime.flush();
    expect(root.props.val).toBe(30);
    expect(root.props.sib).toBe(1);
  });

  it("handles {count && <Child />} boolean-memoized without tearing down on 1 -> 2 and without rendering 0", () => {
    const events: string[] = [];
    const mod = loadSource(`
      import { useState, useResource, type i32 } from "levia-js";

      function Box(props: { onEvent: (e: string) => void }) {
        useResource(
          () => { props.onEvent("mount"); return 1; },
          () => { props.onEvent("unmount"); },
        );
        return <host kind="box" />;
      }

      export function App(props: { onEvent: (e: string) => void; onReady: (setC: (n: number) => void) => void }) {
        const [count, setCount] = useState<i32>(0);
        props.onReady((n: number) => setCount(n));
        return (
          <>
            {count && <Box onEvent={props.onEvent} />}
          </>
        );
      }
    `);

    let setCount!: (n: number) => void;
    mod.App({
      onEvent: (e: string) => events.push(e),
      onReady: (fn: (n: number) => void) => { setCount = fn; },
    });

    expect(events).toEqual([]);
    setCount(1);
    runtime.flush();
    expect(events).toEqual(["mount"]);

    // 1 -> 2 stays truthy: must NOT unmount/remount
    setCount(2);
    runtime.flush();
    expect(events).toEqual(["mount"]);

    setCount(0);
    runtime.flush();
    expect(events).toEqual(["mount", "unmount"]);
  });

  it("supports chained ternaries, null/false branches, and top-level conditional return", () => {
    const logs: string[] = [];
    const mod = loadSource(`
      import { useState, useEffect, type i32 } from "levia-js";

      function Tag(props: { name: string; onLog: (s: string) => void }) {
        const [k] = useState<i32>(0);
        useEffect(() => { props.onLog(props.name); }, [k]);
        return <host kind={props.name} />;
      }

      export function App(props: { onLog: (s: string) => void; onReady: (setMode: (n: number) => void) => void }) {
        const [mode, setMode] = useState<i32>(0);
        props.onReady((n: number) => setMode(n));
        return mode === 0 ? (
          <Tag name="zero" onLog={props.onLog} />
        ) : mode === 1 ? (
          <Tag name="one" onLog={props.onLog} />
        ) : mode === 2 ? null : (
          <Tag name="other" onLog={props.onLog} />
        );
      }
    `);

    let setMode!: (n: number) => void;
    mod.App({
      onLog: (s: string) => logs.push(s),
      onReady: (fn: (n: number) => void) => { setMode = fn; },
    });

    expect(logs).toEqual(["zero"]);
    setMode(1);
    runtime.flush();
    expect(logs).toEqual(["zero", "one"]);
    setMode(2);
    runtime.flush();
    expect(logs).toEqual(["zero", "one"]);
    setMode(3);
    runtime.flush();
    expect(logs).toEqual(["zero", "one", "other"]);
  });
});
