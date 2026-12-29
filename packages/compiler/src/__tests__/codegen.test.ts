import { describe, expect, it } from "vitest";
import { createGenericBackend } from "../backend.ts";
import { compileProgram } from "../program.ts";
import { compile, compileProjectFromLoader } from "../project.ts";
import type { ParsedModule } from "../ir.ts";

describe("@levia/compiler: pipeline & loader contracts", () => {
  it("generates prev/curr/next columns, registerStagingCommit, defineOperator, registerSink, and registerCompact via compileProgram", () => {
    const { code, components } = compileProgram([
      {
        name: "Counter",
        atomics: [
          { name: "count", type: "i32", initExpr: "0" },
          { name: "unused", type: "f32", initExpr: "1" },
        ],
        memos: [{ name: "doubled", type: "i32", expr: "count * 2", deps: [] }],
        effects: [{ body: "if (count > 0) unused.next = count;", deps: ["count"] }],
        init: [
          { kind: "atomic", index: 0 },
          { kind: "atomic", index: 1 },
          { kind: "memo", index: 0 },
          { kind: "effect", index: 0 },
        ],
        hosts: [
          {
            id: "host0",
            props: [
              { propName: "value", expr: "doubled" },
              { propName: "onInc", expr: "() => { setCount(count + 1); }", isEvent: true },
            ],
          },
        ],
      },
    ]);

    expect(components).toEqual(["Counter"]);
    expect(code).toContain("count__next:");
    expect(code).toContain("count__prev:");
    expect(code).toContain("doubled__prev:");
    expect(code).not.toContain("unused__prev:");
    expect(code).toContain("registerStagingCommit(");
    expect(code).toContain("defineOperator(");
    expect(code).toContain("registerSink(");
    expect(code).toContain("registerCompact(");
  });

  it("supports compileProjectFromLoader with per-file moduleCache and dependency reporting", () => {
    const files: Record<string, string> = {
      "/src/Child.tsx": `
        import { type Reactive, type i32 } from "levia-js";
        export function Child(props: { v: Reactive<i32> }) {
          return <host value={props.v} />;
        }
      `,
      "/src/App.tsx": `
        import { useState, type i32 } from "levia-js";
        import { Child } from "./Child.tsx";
        export function App() {
          const [n, setN] = useState<i32>(1);
          return <Child v={n} />;
        }
      `,
    };
    let readCount = 0;
    const moduleCache = new Map<string, ParsedModule>();
    const loader = {
      moduleCache,
      readFile(filePath: string) {
        readCount++;
        return files[filePath];
      },
      resolveImport(fromFile: string, spec: string) {
        if (fromFile === "/src/App.tsx" && spec === "./Child.tsx") {
          return "/src/Child.tsx";
        }
        return null;
      },
    };

    const r1 = compileProjectFromLoader("/src/App.tsx", loader);
    expect(r1.dependencies).toEqual(["/src/App.tsx", "/src/Child.tsx"]);
    expect(r1.components).toEqual(["Child", "App"]);
    expect(r1.code).toContain("export function App(");
    expect(readCount).toBe(2);

    // Second compile reuses cached ParsedModules with zero re-reads
    const r2 = compileProjectFromLoader("/src/App.tsx", loader);
    expect(r2.code).toBe(r1.code);
    expect(readCount).toBe(2);

    // Invalidating Child.tsx re-reads only Child.tsx
    moduleCache.delete("/src/Child.tsx");
    const r3 = compileProjectFromLoader("/src/App.tsx", loader);
    expect(r3.code).toBe(r1.code);
    expect(readCount).toBe(3);
  });

  it("preserves external non-component imports and ignores type-only relative imports when inlineNonComponentFiles is false", () => {
    const files: Record<string, string> = {
      "/src/shared/math.ts": `export function double(n: number) { return n * 2; }`,
      "/src/shared/types.ts": `export type Seed = { value: number };`,
      "/src/sub/Child.tsx": `
        import { type Reactive, type i32 } from "levia-js";
        import { double } from "../shared/math.ts";
        export function Child(props: { v: Reactive<i32> }) {
          return <host value={double(props.v)} />;
        }
      `,
      "/src/App.tsx": `
        import { useState, type i32 } from "levia-js";
        import type { Seed } from "./shared/types.ts";
        import { Child } from "./sub/Child.tsx";
        export function App(props: { seed: Seed }) {
          const [n, setN] = useState<i32>(props.seed.value);
          return <Child v={n} />;
        }
      `,
    };

    const res = compileProjectFromLoader("/src/App.tsx", {
      inlineNonComponentFiles: false,
      readFile(p) {
        return files[p];
      },
      resolveImport(fromFile, spec) {
        if (fromFile === "/src/App.tsx" && spec === "./sub/Child.tsx") {
          return "/src/sub/Child.tsx";
        }
        if (fromFile === "/src/sub/Child.tsx" && spec === "../shared/math.ts") {
          return "/src/shared/math.ts";
        }
        return null;
      },
    });

    expect(res.dependencies).toEqual(["/src/App.tsx", "/src/sub/Child.tsx"]);
    expect(res.code).toContain(`import { double } from "/src/shared/math.ts";`);
    expect(res.code).not.toContain("types.ts");
  });

  it("emits renderer-agnostic HostTemplateNode blueprints and prunes static child ref columns when backend supports templates", () => {
    const src = `
      import { useState, type i32 } from "levia-js";
      export function Card() {
        const [count, setCount] = useState<i32>(0);
        return (
          <div className="card">
            <h1>Title</h1>
            <p>{count}</p>
            <button onClick={() => { setCount(count + 1); }}>Inc</button>
          </div>
        );
      }
    `;

    const plain = compile(src, "Card.tsx");
    expect(plain.code).not.toContain("createTemplate");
    expect(plain.code).toContain("host1: \"ref\""); // h1 kept without template feature
    expect(plain.code).toContain("host3: \"ref\""); // button kept without template feature

    const templated = compile(src, "Card.tsx", {
      backend: createGenericBackend({ templates: true }),
    });
    expect(templated.code).toMatch(/createTemplate\(\{\s*"tag":\s*"div"/);
    expect(templated.code).not.toContain("<div"); // zero HTML strings in compiler output!
    expect(templated.code).not.toContain("firstChild"); // zero DOM traversal in compiler output!
    expect(templated.code).not.toContain("appendChild"); // zero DOM mutation in compiler output!
    expect(templated.code).toContain("insertHost(__h)");
    expect(templated.code).not.toContain("host1: \"ref\""); // static h1 pruned!
    expect(templated.code).not.toContain("host3: \"ref\""); // static button pruned!
    expect(templated.code).toContain("host0: \"ref\""); // root div kept
    expect(templated.code).toContain("host2: \"ref\""); // dynamic <p> kept
  });
});
