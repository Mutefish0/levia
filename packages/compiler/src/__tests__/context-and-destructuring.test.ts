import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile, compileProject } from "../parse.ts";
import { loadCompiled, loadSource } from "./compiled-module.ts";

describe("Levia 1-Level Props Destructuring", () => {
  it("supports 1-level destructured static, Reactive<T>, renamed, and callback props without losing reactivity", () => {
    const log: string[] = [];

    const mod = loadSource(`
      import { useState, useMemo, useEffect, type Reactive, type i32 } from "levia-js";

      function Leaf({ val }: { val: Reactive<i32> }) {
        return <host leafVal={val} />;
      }

      function Display({
        label: title,
        count: c,
        onInc,
        onLog,
      }: {
        label: string;
        count: Reactive<i32>;
        onInc: () => void;
        onLog: (s: string) => void;
      }) {
        const doubled = useMemo<i32>(() => c * 2);
        useEffect(() => {
          onLog(title + ":" + c + ":" + doubled);
        }, [c]);
        return (
          <>
            <host text={title} doubled={doubled} onClick={onInc} />
            <Leaf val={c} />
          </>
        );
      }

      export function App({ prefix, onLog }: { prefix: string; onLog: (s: string) => void }) {
        const [count, setCount] = useState<i32>(1);
        return (
          <Display
            label={prefix}
            count={count}
            onInc={() => { setCount(count + 1); }}
            onLog={onLog}
          />
        );
      }
    `);

    const host = mod.App({ prefix: "cnt", onLog: (s: string) => log.push(s) });
    expect(log).toEqual(["cnt:1:2"]);
    expect(host.props.text).toBe("cnt");
    expect(host.props.doubled).toBe(2);
    log.length = 0;

    host.props.onClick();
    runtime.flush();
    expect(log).toEqual(["cnt:2:4"]);
    expect(host.props.doubled).toBe(4);
  });

  it("rejects rest, nested, default-value props destructuring and .next writes on destructured Reactive<T>", () => {
    expect(() =>
      compile(`
        export function A({ a, ...rest }: { a: number }) {
          return <host v={a} />;
        }
      `),
    ).toThrow(/Rest destructuring/);

    expect(() =>
      compile(`
        export function A({ a: { b } }: { a: { b: number } }) {
          return <host v={b} />;
        }
      `),
    ).toThrow(/Nested destructuring/);

    expect(() =>
      compile(`
        export function A({ a = 1 }: { a?: number }) {
          return <host v={a} />;
        }
      `),
    ).toThrow(/Nested destructuring and default values/);

    expect(() =>
      compile(`
        import { useState, type Reactive, type i32 } from "levia-js";
        function Child({ c }: { c: Reactive<i32> }) {
          return <host onClick={() => { c = 2; }} />;
        }
        export function App() {
          const [x, setX] = useState<i32>(1);
          return <Child c={x} />;
        }
      `),
    ).toThrow(/Cannot assign directly|read-only/i);
  });
});

describe("Levia Compile-Time Context API (createContext / Provider / useContext)", () => {
  it("supports whole-object and 1-level destructured useContext across intermediate components with Static + Reactive<T> + callback fields", () => {
    const log: string[] = [];

    const mod = loadSource(`
      import {
        createContext,
        useContext,
        useState,
        useMemo,
        useEffect,
        type Reactive,
        type i32,
      } from "levia-js";

      const ThemeCtx = createContext<{
        color: Reactive<string>;
        fontSize: i32;
        onToggle: () => void;
      }>();

      function WholeConsumer(props: { onLog: (s: string) => void }) {
        const theme = useContext(ThemeCtx);
        const summary = useMemo<string>(() => theme.color + "@" + theme.fontSize);
        useEffect(() => {
          props.onLog("whole:" + summary);
        }, [theme.color]);
        return <host summary={summary} onToggle={theme.onToggle} />;
      }

      function DestructuredConsumer(props: { onLog: (s: string) => void }) {
        const { color, fontSize: size } = useContext(ThemeCtx);
        useEffect(() => {
          props.onLog("dest:" + color + ":" + size);
        }, [color]);
        return <host color={color} size={size} />;
      }

      function MiddleWrapper(props: { onLog: (s: string) => void }) {
        return (
          <>
            <WholeConsumer onLog={props.onLog} />
            <DestructuredConsumer onLog={props.onLog} />
          </>
        );
      }

      export function App(props: { onLog: (s: string) => void }) {
        const [color, setColor] = useState<string>("dark");
        return (
          <ThemeCtx.Provider
            color={color}
            fontSize={14}
            onToggle={() => {
              setColor(color === "dark" ? "light" : "dark");
            }}
          >
            <MiddleWrapper onLog={props.onLog} />
          </ThemeCtx.Provider>
        );
      }
    `);

    const host = mod.App({ onLog: (s: string) => log.push(s) });
    expect(log).toEqual(["whole:dark@14", "dest:dark:14"]);
    expect(host.props.summary).toBe("dark@14");
    log.length = 0;

    host.props.onToggle();
    runtime.flush();
    expect(log).toEqual(["whole:light@14", "dest:light:14"]);
    expect(host.props.summary).toBe("light@14");
  });

  it("propagates Context across nested <List> tables and supports nested shadowing Providers", () => {
    const log: string[] = [];

    const mod = loadSource(`
      import {
        createContext,
        useContext,
        useState,
        useEffect,
        useList,
        List,
        type Reactive,
        type i32,
      } from "levia-js";

      const ThemeCtx = createContext<{
        color: Reactive<string>;
        fontSize: i32;
      }>();

      type Row = { idTag: i32 };

      function Leaf(props: { tag: i32; onLog: (s: string) => void }) {
        const { color, fontSize } = useContext(ThemeCtx);
        useEffect(() => {
          props.onLog(props.tag + ":" + color + ":" + fontSize);
        }, [color]);
        return <host v={color} />;
      }

      export function App(props: { onLog: (s: string) => void }) {
        const [outerColor, setOuterColor] = useState<string>("dark");
        const [innerColor, setInnerColor] = useState<string>("blue");
        const rows = useList<Row>([{ idTag: 1 }, { idTag: 2 }]);
        return (
          <>
            <host
              onOuter={() => { setOuterColor("light"); }}
              onInner={() => { setInnerColor("green"); }}
            />
            <ThemeCtx.Provider color={outerColor} fontSize={12}>
              <List of={rows}>
                {(r) => <Leaf tag={r.idTag} onLog={props.onLog} />}
              </List>
              <ThemeCtx.Provider color={innerColor} fontSize={18}>
                <Leaf tag={99} onLog={props.onLog} />
              </ThemeCtx.Provider>
            </ThemeCtx.Provider>
          </>
        );
      }
    `);

    const host = mod.App({ onLog: (s: string) => log.push(s) });
    expect(log).toEqual(["1:dark:12", "2:dark:12", "99:blue:18"]);
    log.length = 0;

    // Updating outerColor only updates rows under outer Provider, not shadowed inner Leaf
    host.props.onOuter();
    runtime.flush();
    expect(log).toEqual(["1:light:12", "2:light:12"]);
    log.length = 0;

    // Updating innerColor only updates shadowed inner Leaf
    host.props.onInner();
    runtime.flush();
    expect(log).toEqual(["99:green:18"]);
  });

  it("supports cross-file export/import of createContext in compileProject", () => {
    const result = compileProject(
      {
        "src/theme.ts": `
          import { createContext, type Reactive, type i32 } from "levia-js";
          export const ThemeCtx = createContext<{
            color: Reactive<string>;
            fontSize: i32;
          }>();
        `,
        "src/Button.tsx": `
          import { useContext, useEffect } from "levia-js";
          import { ThemeCtx } from "./theme";

          export function Button(props: { onLog: (s: string) => void }) {
            const { color, fontSize } = useContext(ThemeCtx);
            useEffect(() => {
              props.onLog("btn:" + color + ":" + fontSize);
            }, [color]);
            return <host color={color} />;
          }
        `,
        "src/App.tsx": `
          import { useState } from "levia-js";
          import { ThemeCtx } from "./theme";
          import { Button } from "./Button";

          export function App(props: { onLog: (s: string) => void }) {
            const [color, setColor] = useState<string>("ocean");
            return (
              <>
                <host onSwitch={() => { setColor("sunset"); }} />
                <ThemeCtx.Provider color={color} fontSize={16}>
                  <Button onLog={props.onLog} />
                </ThemeCtx.Provider>
              </>
            );
          }
        `,
      },
      "src/App.tsx",
    );

    const log: string[] = [];
    const mod = loadCompiled(result.code);
    const host = mod.App({ onLog: (s: string) => log.push(s) });
    expect(log).toEqual(["btn:ocean:16"]);
    log.length = 0;

    host.props.onSwitch();
    runtime.flush();
    expect(log).toEqual(["btn:sunset:16"]);
  });

  it("enforces compile-time Context contracts (missing provider, missing field, Source<T> forbidden, static dep forbidden, non-object type)", () => {
    // Missing Provider
    expect(() =>
      compile(`
        import { createContext, useContext, type Reactive } from "levia-js";
        const ThemeCtx = createContext<{ color: Reactive<string> }>();
        export function App() {
          const { color } = useContext(ThemeCtx);
          return <host c={color} />;
        }
      `),
    ).toThrow(/no enclosing <ThemeCtx\.Provider>/);

    // Missing required field on Provider
    expect(() =>
      compile(`
        import { createContext, useContext, useState, type Reactive } from "levia-js";
        const ThemeCtx = createContext<{ color: Reactive<string>; fontSize: number }>();
        function Child() {
          const { color } = useContext(ThemeCtx);
          return <host c={color} />;
        }
        export function App() {
          const [color, setColor] = useState<string>("dark");
          return (
            <ThemeCtx.Provider color={color}>
              <Child />
            </ThemeCtx.Provider>
          );
        }
      `),
    ).toThrow(/missing required field "fontSize"/);

    // Source<T> forbidden in createContext
    expect(() =>
      compile(`
        import { createContext, type Source, type i32 } from "levia-js";
        const BadCtx = createContext<{ n: Source<i32> }>();
        export function App() {
          return <host />;
        }
      `),
    ).toThrow(/Source<T> props are forbidden/);

    // Static context field in useEffect deps
    expect(() =>
      compile(`
        import { createContext, useContext, useEffect, useState, type Reactive } from "levia-js";
        const ThemeCtx = createContext<{ color: Reactive<string>; fontSize: number }>();
        function Child() {
          const { fontSize } = useContext(ThemeCtx);
          useEffect(() => {
            console.log(fontSize);
          }, [fontSize]);
          return <host />;
        }
        export function App() {
          const [color, setColor] = useState<string>("dark");
          return (
            <ThemeCtx.Provider color={color} fontSize={14}>
              <Child />
            </ThemeCtx.Provider>
          );
        }
      `),
    ).toThrow(/Unknown dependency "fontSize"/);

    // Non-object type argument to createContext
    expect(() =>
      compile(`
        import { createContext } from "levia-js";
        const BadCtx = createContext<number>();
        export function App() {
          return <host />;
        }
      `),
    ).toThrow(/1-level object type argument/);
  });

  it("rewrites useEffect early return to zero-closure labeled block across mount, update, loops, try/finally, return expr, nested fns, and <List>", () => {
    const src = `
      import { useState, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      type Item = { idTag: i32 };

      function Row({ tag, tick, onLog }: { tag: i32; tick: Reactive<i32>; onLog: (s: string) => void }) {
        // 1. Simple early return + nested function return (nested return must stay untouched)
        useEffect(() => {
          const calc = (n: number) => {
            if (n < 0) return 0;
            return n * 10;
          };
          if (tick === 0) return;
          if (tag === 1 && tick === 1) return onLog("expr-ret:" + calc(tag)) as any;
          onLog("row:" + tag + ":" + calc(tick));
        }, [tick]);

        // 2. Early return inside nested for-loop & try/finally & if/else
        useEffect(() => {
          try {
            for (let i = 0; i < 3; i++) {
              if (tick === 0 && i === 1) return;
            }
            if (tick === 1) return onLog("if-ret:" + tag) as any;
            else onLog("else:" + tag + ":" + tick);
          } finally {
            onLog("fin:" + tag + ":" + tick);
          }
        }, [tick]);

        return <host tag={tag} />;
      }

      export function App(props: { onLog: (s: string) => void }) {
        const [tick, setTick] = useState<i32>(0);
        const rows = useList<Item>([{ idTag: 1 }, { idTag: 2 }]);
        return (
          <>
            <host val={tick} onTick={() => { setTick(tick + 1); }} />
            <List of={rows}>
              {(r) => <Row tag={r.idTag} tick={tick} onLog={props.onLog} />}
            </List>
          </>
        );
      }
    `;

    // Verify zero IIFE closure wrapper is emitted for early returns; labeled block is used instead
    const { code } = compile(src);
    expect(code).toContain("__eff: {");
    expect(code).toContain("break __eff;");
    expect(code).not.toContain("})();");

    const log: string[] = [];
    const mod = loadSource(src);
    const host = mod.App({ onLog: (s: string) => log.push(s) });

    // Mount (tick = 0):
    // - Effect 1 returns early for both rows (no log)
    // - Effect 2 breaks out of inner for-loop & executes finally for both rows
    expect(log).toEqual(["fin:1:0", "fin:2:0"]);
    log.length = 0;

    // tick = 1 (M2 fuses both [tick] effects into one row loop: row 1 eff1+eff2, then row 2 eff1+eff2):
    // - Row 1: eff1 hits `return onLog("expr-ret:10")` (does NOT skip eff2!), eff2 hits `return onLog("if-ret:1")` + finally
    // - Row 2: eff1 logs "row:2:10", eff2 hits `return onLog("if-ret:2")` + finally
    host.props.onTick();
    runtime.flush();
    expect(log).toEqual([
      "expr-ret:10",
      "if-ret:1",
      "fin:1:1",
      "row:2:10",
      "if-ret:2",
      "fin:2:1",
    ]);
    log.length = 0;

    // tick = 2:
    host.props.onTick();
    runtime.flush();
    expect(log).toEqual([
      "row:1:20",
      "else:1:2",
      "fin:1:2",
      "row:2:20",
      "else:2:2",
      "fin:2:2",
    ]);
  });

  it("avoids label collision when user code already defines __eff: and handles return object literal", () => {
    const src = `
      import { useState, useEffect, type i32 } from "levia-js";

      export function App(props: { onLog: (s: string) => void }) {
        const [n, setN] = useState<i32>(0);
        useEffect(() => {
          __eff: {
            if (n === 1) break __eff;
            if (n === 0) return { a: 1 } as any;
          }
          props.onLog("after:" + n);
        }, [n]);
        return <host onInc={() => { setN(n + 1); }} />;
      }
    `;

    const { code } = compile(src);
    expect(code).toContain("__eff1: {");
    expect(code).toContain("break __eff1;");

    const log: string[] = [];
    const mod = loadSource(src);
    const host = mod.App({ onLog: (s: string) => log.push(s) });
    // n = 0: returned { a: 1 } early from outer effect, did NOT log "after:0"
    expect(log).toEqual([]);

    // n = 1: broke inner __eff:, continued to log "after:1"
    host.props.onInc();
    runtime.flush();
    expect(log).toEqual(["after:1"]);
  });
});
