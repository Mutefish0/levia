import { describe, expect, it } from "vitest";
import { compile } from "../project.ts";

describe("Levia AST Codegen & V3 SourceMap", () => {
  it("generates a valid V3 SourceMap with source filename, sourcesContent, and non-empty mappings", () => {
    const src = `
      import { useState, useMemo, useEffect, type i32 } from "levia-js";

      export function Counter() {
        const [count, setCount] = useState<i32>(0);
        const [pos, setPos] = useState<{ x: number; y: number }>({ x: 1, y: 2 });
        const doubled = useMemo<i32>(() => count * 2);

        useEffect(() => {
          void doubled;
        }, [doubled]);

        return (
          <host
            count={count}
            x={pos.x}
            onInc={() => setCount(count + 1)}
            onMove={() => setPos((p) => ({ ...p, x: p.x + 1 }))}
          />
        );
      }
    `;

    const result = compile(src, "src/Counter.tsx");
    expect(result.code).toBeTruthy();
    expect(result.map).toBeTruthy();
    expect(result.map.version).toBe(3);
    expect(result.map.sources).toEqual(["src/Counter.tsx"]);
    expect(result.map.sourcesContent).toEqual([src]);
    expect(typeof result.map.mappings).toBe("string");
    expect(result.map.mappings.length).toBeGreaterThan(10);
  });

  it("preserves exact per-statement line mappings for multi-line useMemo, onClick, and JSX return", () => {
    const src = [
      'import { useMemo, useState } from "levia-js";',
      "",
      "export function Counter() {",
      "  const [count, setCount] = useState<number>(0);",
      "  const doubled = useMemo<number>(() => {",
      '    console.log("calc");',
      "    return count * 2;",
      "  });",
      "",
      "  return (",
      '    <div className="card">',
      "      <button",
      "        onClick={() => {",
      "          setCount(count + 1);",
      "        }}",
      "      >",
      "        {doubled}",
      "      </button>",
      "    </div>",
      "  );",
      "}",
    ].join("\n");

    const result = compile(src, "src/Counter.tsx");
    const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const decodeVLQ = (s: string): number[] => {
      const out: number[] = [];
      let i = 0;
      while (i < s.length) {
        let v = 0;
        let sh = 0;
        let b: number;
        do {
          b = B64.indexOf(s[i++]);
          v |= (b & 31) << sh;
          sh += 5;
        } while (b & 32);
        out.push(v & 1 ? -(v >> 1) : v >> 1);
      }
      return out;
    };

    const mappedLines = new Set<number>();
    let srcLine = 0;
    for (const line of result.map.mappings.split(";")) {
      if (!line) continue;
      for (const seg of line.split(",")) {
        const f = decodeVLQ(seg);
        if (f.length >= 4) {
          srcLine += f[2];
          mappedLines.add(srcLine + 1);
        }
      }
    }

    expect(mappedLines.has(3)).toBe(true); // export function Counter()
    expect(mappedLines.has(4)).toBe(true); // useState
    expect(mappedLines.has(6)).toBe(true); // console.log inside useMemo
    expect(mappedLines.has(7)).toBe(true); // return count * 2 inside useMemo
    expect(mappedLines.has(10)).toBe(true); // return (
    expect(mappedLines.has(14)).toBe(true); // setCount(count + 1) inside onClick
  });

  it("emits local const bindings for reactive vars when debugLocals is true and omits them when false", () => {
    const src = `
      import { useState, useMemo, useEffect } from "levia-js";

      export function Sim() {
        const [dx, setDx] = useState<number>(3);
        const [pos, setPos] = useState<{ x: number; y: number }>({ x: 1, y: 2 });
        const inv = useMemo<number>(() => 1 / dx);
        const sum = useMemo<number>(() => {
          return dx + inv;
        });

        useEffect(() => {
          if (dx === 0) return;
          const res = pos.x + sum + inv;
          void res;
        }, [dx, pos.x, sum, inv]);

        return (
          <host
            onClick={() => {
              setDx(dx + 1);
            }}
            onReset={() => setPos({ x: 0, y: 0 })}
          />
        );
      }
    `;

    const devRes = compile(src, "src/Sim.tsx", { debugLocals: true });
    // useEffect has local const bindings for dx, inv, sum, and record pos
    expect(devRes.code).toContain("const dx =");
    expect(devRes.code).toContain("const inv =");
    expect(devRes.code).toContain("const sum =");
    expect(devRes.code).toContain("const pos = {");
    expect(devRes.code).toContain("const res = pos.x + sum + inv;");
    // useMemo preserves readable expression using local bindings
    expect(devRes.code).toContain("return 1 / dx;");
    expect(devRes.code).toContain("return dx + inv;");
    // onClick binds dx locally
    expect(devRes.code).toContain("Sim_set_dx(__id, __myGen, dx + 1)");

    const prodRes = compile(src, "src/Sim.tsx", { debugLocals: false });
    expect(prodRes.code).not.toContain("const dx =");
    expect(prodRes.code).not.toContain("const inv =");
    expect(prodRes.code).not.toContain("const sum =");
    expect(prodRes.code).not.toContain("const pos = {");
  });
});
