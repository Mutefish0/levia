import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile, compileProject } from "../parse.ts";
import { loadCompiled, loadSource } from "./compiled-module.ts";

describe("Levia 1-Level Props Destructuring", () => {
  it("supports 1-level destructured static, Reactive<T>, renamed, and callback props without losing reactivity", () => {
    const log: string[] = [];

    const mod = loadSource(`
      import { useSource, useMemo, useEffect, type Reactive, type i32 } from "levia-js";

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
        const count = useSource<i32>(1);
        return (
          <Display
            label={prefix}
            count={count}
            onInc={() => { count.next = count + 1; }}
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
        import { useSource, type Reactive, type i32 } from "levia-js";
        function Child({ c }: { c: Reactive<i32> }) {
          return <host onClick={() => { c.next = 2; }} />;
        }
        export function App() {
          const x = useSource<i32>(1);
          return <Child c={x} />;
        }
      `),
    ).toThrow(/read-only|readonly|\.next/i);
  });
});

describe("Levia Compile-Time Context API (createContext / Provider / useContext)", () => {
  it("supports whole-object and 1-level destructured useContext across intermediate components with Static + Reactive<T> + callback fields", () => {
    const log: string[] = [];

    const mod = loadSource(`
      import {
        createContext,
        useContext,
        useSource,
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
        const color = useSource<string>("dark");
        return (
          <ThemeCtx.Provider
            color={color}
            fontSize={14}
            onToggle={() => {
              color.next = color === "dark" ? "light" : "dark";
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
        useSource,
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
        const outerColor = useSource<string>("dark");
        const innerColor = useSource<string>("blue");
        const rows = useList<Row>([{ idTag: 1 }, { idTag: 2 }]);
        return (
          <>
            <host
              onOuter={() => { outerColor.next = "light"; }}
              onInner={() => { innerColor.next = "green"; }}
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
          import { useSource } from "levia-js";
          import { ThemeCtx } from "./theme";
          import { Button } from "./Button";

          export function App(props: { onLog: (s: string) => void }) {
            const color = useSource<string>("ocean");
            return (
              <>
                <host onSwitch={() => { color.next = "sunset"; }} />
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
        import { createContext, useContext, useSource, type Reactive } from "levia-js";
        const ThemeCtx = createContext<{ color: Reactive<string>; fontSize: number }>();
        function Child() {
          const { color } = useContext(ThemeCtx);
          return <host c={color} />;
        }
        export function App() {
          const color = useSource<string>("dark");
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
        import { createContext, useContext, useEffect, useSource, type Reactive } from "levia-js";
        const ThemeCtx = createContext<{ color: Reactive<string>; fontSize: number }>();
        function Child() {
          const { fontSize } = useContext(ThemeCtx);
          useEffect(() => {
            console.log(fontSize);
          }, [fontSize]);
          return <host />;
        }
        export function App() {
          const color = useSource<string>("dark");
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
});
