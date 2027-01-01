import { describe, expect, it } from "vitest";
import { flush } from "levia-js";
import { compile } from "../index.js";
import { loadCompiled } from "./compiled-module.js";

describe("Automatic type inference for useState() and useMemo()", () => {
  it("infers scalar types (number, string, bool) and derived useMemo types without explicit generics", () => {
    const src = `
      import { useState, useMemo, useEffect } from "levia-js";

      export function App(props: {
        initialLabel: string;
        onLog: (s: string) => void;
        onReady: (api: { inc: () => void; toggle: () => void; setLabel: (s: string) => void }) => void;
      }) {
        const [count, setCount] = useState(0);
        const [neg, setNeg] = useState(-5);
        const [flag, setFlag] = useState(false);
        const [label, setLabel] = useState(props.initialLabel);

        const doubled = useMemo(() => count * 2);
        const sum = useMemo(() => count + neg);
        const isPositive = useMemo(() => sum > 0 && !flag);
        const summary = useMemo(() => \`\${label}:\${doubled}:\${isPositive}\`);

        props.onReady({
          inc: () => { setCount(count + 1); setNeg(neg + 2); },
          toggle: () => setFlag(!flag),
          setLabel: (s: string) => setLabel(s),
        });

        useEffect(() => {
          props.onLog(summary);
        }, [summary]);

        return <host text={summary} />;
      }
    `;

    const logs: string[] = [];
    let api!: { inc: () => void; toggle: () => void; setLabel: (s: string) => void };
    const { code } = compile(src, "InferScalars.tsx");
    const mod = loadCompiled(code);
    mod.App({
      initialLabel: "init",
      onLog: (s: string) => logs.push(s),
      onReady: (a: typeof api) => { api = a; },
    });

    expect(logs).toEqual(["init:0:false"]);

    api.inc(); // count=1, neg=-3, sum=-2, doubled=2, isPositive=false
    flush();
    expect(logs).toEqual(["init:0:false", "init:2:false"]);

    api.inc(); // count=2, neg=-1, sum=1, doubled=4, isPositive=true
    flush();
    expect(logs).toEqual(["init:0:false", "init:2:false", "init:4:true"]);

    api.toggle(); // flag=true -> isPositive=false
    api.setLabel("done");
    flush();
    expect(logs).toEqual(["init:0:false", "init:2:false", "init:4:true", "done:4:false"]);

    mod.App_dispose();
  });

  it("infers 1-level flat record types for useState({ ... }) and useMemo(() => ({ ... }))", () => {
    const src = `
      import { useState, useMemo, useEffect } from "levia-js";

      export function App(props: {
        onLog: (s: string) => void;
        onReady: (move: (x: number, y: number) => void) => void;
      }) {
        const [pos, setPos] = useState({ x: 1, y: 2, tag: "p" });
        const shifted = useMemo(() => ({ x: pos.x + 10, y: pos.y * 2 }));

        props.onReady((x: number, y: number) => setPos({ x, y, tag: "moved" }));

        useEffect(() => {
          props.onLog(pos.tag + ":" + shifted.x + "," + shifted.y);
        }, [pos.tag, shifted.x, shifted.y]);

        return <host />;
      }
    `;

    const logs: string[] = [];
    let move!: (x: number, y: number) => void;
    const { code } = compile(src, "InferRecords.tsx");
    const mod = loadCompiled(code);
    mod.App({
      onLog: (s: string) => logs.push(s),
      onReady: (fn: (x: number, y: number) => void) => { move = fn; },
    });

    expect(logs).toEqual(["p:11,4"]);
    move(5, 6);
    flush();
    expect(logs).toEqual(["p:11,4", "moved:15,12"]);
    mod.App_dispose();
  });

  it("infers conditional expression types in useMemo (ternary returning strings or numbers)", () => {
    const src = `
      import { useState, useMemo, useEffect } from "levia-js";

      export function App(props: {
        onLog: (s: string) => void;
        onReady: (setA: (n: number) => void) => void;
      }) {
        const [a, setA] = useState(0);
        const status = useMemo(() => (a > 0 ? "positive" : "non-positive"));
        const clamped = useMemo(() => (a > 10 ? 10 : a));

        props.onReady((n: number) => setA(n));

        useEffect(() => {
          props.onLog(status + ":" + clamped);
        }, [status, clamped]);

        return <host />;
      }
    `;

    const logs: string[] = [];
    let setA!: (n: number) => void;
    const { code } = compile(src, "InferTernary.tsx");
    const mod = loadCompiled(code);
    mod.App({
      onLog: (s: string) => logs.push(s),
      onReady: (fn: (n: number) => void) => { setA = fn; },
    });

    expect(logs).toEqual(["non-positive:0"]);
    setA(5);
    flush();
    expect(logs).toEqual(["non-positive:0", "positive:5"]);
    setA(20);
    flush();
    expect(logs).toEqual(["non-positive:0", "positive:5", "positive:10"]);
    mod.App_dispose();
  });

  it("still asks for an explicit generic when type cannot be inferred statically (e.g. external call)", () => {
    expect(() =>
      compile(
        `
        import { useState } from "levia-js";
        declare function getInitial(): number;
        export function App() {
          const [x, setX] = useState(getInitial());
          return <host x={x} />;
        }
        `,
        "UninferableState.tsx",
      ),
    ).toThrow(/useState/);

    expect(() =>
      compile(
        `
        import { useState, useMemo } from "levia-js";
        declare function compute(v: number): number;
        export function App() {
          const [x] = useState(1);
          const y = useMemo(() => compute(x));
          return <host y={y} />;
        }
        `,
        "UninferableMemo.tsx",
      ),
    ).toThrow(/useMemo/);
  });
});
