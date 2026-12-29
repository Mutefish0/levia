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
});
