import { describe, expect, it } from "vitest";
import { compile, compileProjectFromLoader } from "../project.ts";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decodeVLQ(s: string): number[] {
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
}

function decodeMappedLinesBySource(map: any): Map<string, Set<number>> {
  const bySource = new Map<string, Set<number>>();
  let srcIdx = 0;
  let srcLine = 0;
  for (const line of map.mappings.split(";")) {
    if (!line) continue;
    for (const seg of line.split(",")) {
      const f = decodeVLQ(seg);
      if (f.length >= 4) {
        srcIdx += f[1];
        srcLine += f[2];
        const source = map.sources[srcIdx];
        if (source) {
          let set = bySource.get(source);
          if (!set) {
            set = new Set<number>();
            bySource.set(source, set);
          }
          set.add(srcLine + 1);
        }
      }
    }
  }
  return bySource;
}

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

  it("maps partitioned cross-file child components back to their own .tsx files and exact lines", () => {
    const badgeSrc = [
      'import { useState, useMemo, useEffect, type Reactive } from "levia-js";', // 1
      "", // 2
      "export function Badge(props: { factor: Reactive<number> }) {", // 3
      "  const [clicks, setClicks] = useState<number>(1);", // 4
      "  const score = useMemo<number>(() => {", // 5
      "    const base = clicks * props.factor;", // 6
      "    return base + 10;", // 7
      "  });", // 8
      "  useEffect(() => {", // 9
      "    void score;", // 10
      "  }, [score]);", // 11
      "  return (", // 12
      "    <host", // 13
      "      score={score}", // 14
      "      onClick={() => {", // 15
      "        setClicks(clicks + 1);", // 16
      "      }}", // 17
      "    />", // 18
      "  );", // 19
      "}", // 20
    ].join("\n");

    const appSrc = [
      'import { useState } from "levia-js";', // 1
      'import { Badge } from "./Badge";', // 2
      "", // 3
      "export function App() {", // 4
      "  const [factor, setFactor] = useState<number>(2);", // 5
      "  return (", // 6
      "    <>", // 7
      "      <host onBump={() => setFactor(factor + 1)} />", // 8
      "      <Badge factor={factor} />", // 9
      "      <Badge factor={factor} />", // 10
      "    </>", // 11
      "  );", // 12
      "}", // 13
    ].join("\n");

    const files: Record<string, string> = {
      "src/App.tsx": appSrc,
      "src/Badge.tsx": badgeSrc,
    };

    const res = compileProjectFromLoader("src/App.tsx", {
      // Force Badge siblings to be partitioned into their own table
      partitionHeuristic: {
        maxCols: 1,
        fragmentCols: 0,
        sharedGroupMinCols: 1,
        sharedGroupMinCount: 2,
      },
      readFile: (p) => files[p],
      resolveImport: (from, spec) => {
        if (from === "src/App.tsx" && spec === "./Badge") return "src/Badge.tsx";
        return null;
      },
    });

    expect(res.map).toBeTruthy();
    expect(res.map.version).toBe(3);
    expect(res.map.sources).toContain("src/App.tsx");
    expect(res.map.sources).toContain("src/Badge.tsx");
    expect(res.map.sourcesContent[res.map.sources.indexOf("src/App.tsx")]).toBe(appSrc);
    expect(res.map.sourcesContent[res.map.sources.indexOf("src/Badge.tsx")]).toBe(badgeSrc);

    const bySource = decodeMappedLinesBySource(res.map);
    const badgeLines = bySource.get("src/Badge.tsx");
    expect(badgeLines).toBeDefined();
    expect(badgeLines!.has(4)).toBe(true); // useState in Badge.tsx
    expect(badgeLines!.has(6)).toBe(true); // const base = ... in Badge.tsx useMemo
    expect(badgeLines!.has(7)).toBe(true); // return base + 10 in Badge.tsx useMemo
    expect(badgeLines!.has(10)).toBe(true); // void score in Badge.tsx useEffect
    expect(badgeLines!.has(16)).toBe(true); // setClicks(clicks + 1) in Badge.tsx onClick

    const appLines = bySource.get("src/App.tsx");
    expect(appLines).toBeDefined();
    expect(appLines!.has(4)).toBe(true); // export function App()
    expect(appLines!.has(5)).toBe(true); // useState in App.tsx
  });

  it("produces deterministic stableTableKey and componentToTables manifest across sibling edits and nested levels", () => {
    const badgeSrc = `
      import { useState, type Reactive } from "levia-js";
      export function Badge(props: { v: Reactive<number> }) {
        const [n, setN] = useState<number>(0);
        return <host v={props.v} n={n} onInc={() => setN(n + 1)} />;
      }
    `;
    const bannerSrc = `
      import { useState } from "levia-js";
      export function Banner() {
        const [open, setOpen] = useState<boolean>(true);
        return <host open={open} onToggle={() => setOpen(!open)} />;
      }
    `;
    const sectionSrc = `
      import { type Reactive } from "levia-js";
      import { Badge } from "./Badge";
      export function Section(props: { v: Reactive<number> }) {
        return <Badge v={props.v} />;
      }
    `;
    const makeApp = (withBanner: boolean) => `
      import { useState } from "levia-js";
      import { Badge } from "./Badge";
      import { Section } from "./Section";
      ${withBanner ? 'import { Banner } from "./Banner";' : ""}
      export function App() {
        const [v, setV] = useState<number>(0);
        return (
          <>
            <host onBump={() => setV(v + 1)} />
            ${withBanner ? "<Banner />" : ""}
            <Section v={v} />
            <Badge v={v} />
          </>
        );
      }
    `;

    const extractEveryChild = (tree: any) => {
      const extractions: any[] = [];
      for (const ch of tree.root.children) {
        if (ch.kind === "component") {
          extractions.push({ kind: "extract", parent: tree.root, child: ch });
        }
      }
      return { extractions };
    };

    const run = (withBanner: boolean) => {
      const files: Record<string, string> = {
        "src/App.tsx": makeApp(withBanner),
        "src/Badge.tsx": badgeSrc,
        "src/Section.tsx": sectionSrc,
        "src/Banner.tsx": bannerSrc,
      };
      return compileProjectFromLoader("src/App.tsx", {
        partitionHeuristic: extractEveryChild,
        readFile: (p) => files[p],
        resolveImport: (_from, spec) => {
          if (spec === "./Badge") return "src/Badge.tsx";
          if (spec === "./Section") return "src/Section.tsx";
          if (spec === "./Banner") return "src/Banner.tsx";
          return null;
        },
      });
    };

    const withoutBanner = run(false);
    const withBanner = run(true);

    // Badge appears at two different levels: App/Section#0/Badge#0 and App/Badge#0
    expect(withoutBanner.componentToTables?.["src/Badge.tsx::Badge"]).toEqual([
      "App/Section#0/Badge#0",
      "App/Badge#0",
    ]);
    // Inserting an unrelated <Banner /> sibling must NOT drift Section or Badge table keys!
    expect(withBanner.componentToTables?.["src/Badge.tsx::Badge"]).toEqual([
      "App/Section#0/Badge#0",
      "App/Badge#0",
    ]);
    expect(withBanner.componentToTables?.["src/Section.tsx::Section"]).toEqual([
      "App/Section#0",
    ]);
    expect(withBanner.componentToTables?.["src/Banner.tsx::Banner"]).toEqual([
      "App/Banner#0",
    ]);

    const badgeEntry = withBanner.tableManifest?.find(
      (e) => e.stableTableKey === "App/Section#0/Badge#0",
    );
    expect(badgeEntry).toBeDefined();
    expect(badgeEntry!.ownerComponent).toBe("Badge");
    expect(badgeEntry!.sourceFile).toBe("src/Badge.tsx");
    expect(badgeEntry!.parentTableKey).toBe("App/Section#0");
    expect(badgeEntry!.stateCols).toContain("n");
  });
});
