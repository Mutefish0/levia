import { describe, expect, it } from "vitest";
import { parseSnippetWithOxc } from "../ast.ts";
import {
  rewriteScopeAware,
  type ReactiveRewriteOptions,
  type WriteContext,
} from "../rewrite.ts";

function dedent(str: string): string {
  const lines = str
    .replace(/^\n/, "")
    .replace(/\n\s*$/, "")
    .split("\n");
  const indent = lines
    .filter((l) => l.trim().length > 0)
    .reduce((min, l) => Math.min(min, l.match(/^(\s*)/)![1].length), Infinity);
  if (!Number.isFinite(indent) || indent === 0) return lines.join("\n");
  return lines.map((l) => l.slice(indent)).join("\n");
}

function defaultSetterMap(reactiveVars: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const v of reactiveVars) {
    const cap = v[0].toUpperCase() + v.slice(1);
    map.set(`set${cap}`, v);
  }
  return map;
}

function makeTestOptions(
  reactiveVars: string[],
  overrides: Partial<ReactiveRewriteOptions> = {},
): ReactiveRewriteOptions {
  return {
    reactiveVars: new Set(reactiveVars),
    setterVars: defaultSetterMap(reactiveVars),
    initialWriteContext: "pipeline",
    emitRead: (name) => `col_${name}[row]`,
    emitAssign: (name, _op, rhs, ctx) =>
      ctx === "pipeline"
        ? `stage_${name}(row, ${rhs})`
        : `extStage_${name}(id, gen, ${rhs})`,
    emitUpdateFn: (name, fnCode, ctx) =>
      ctx === "pipeline"
        ? `update_${name}(row, ${fnCode})`
        : `extUpdate_${name}(id, gen, ${fnCode})`,
    ...overrides,
  };
}

function rewrite(
  rawCode: string,
  reactiveVars: string[],
  overrides: Partial<ReactiveRewriteOptions> = {},
) {
  const src = dedent(rawCode);
  const parsed = parseSnippetWithOxc(src, "body");
  const res = rewriteScopeAware(
    parsed.ast,
    parsed.text,
    makeTestOptions(reactiveVars, overrides),
  );
  return { ...res, code: parsed.unwrap(res.code) };
}

function runCode(
  rawCode: string,
  reactiveVars: string[],
  initialState: Record<string, number>,
  overrides: Partial<ReactiveRewriteOptions> = {},
) {
  const src = dedent(rawCode);
  const parsed = parseSnippetWithOxc(src, "body");

  const curr: Record<string, number> = { ...initialState };
  const next: Record<string, number> = { ...initialState };
  const writes: string[] = [];

  const executable = rewriteScopeAware(
    parsed.ast,
    parsed.text,
    makeTestOptions(reactiveVars, {
      emitRead: (name) => `curr.${name}`,
      emitAssign: (name, _op, rhs, ctx) =>
        `stage("${name}", ${rhs}, "${ctx}")`,
      emitUpdateFn: (name, fnCode, ctx) =>
        `updateFn("${name}", ${fnCode}, "${ctx}")`,
      ...overrides,
    }),
  );
  const unwrappedCode = parsed.unwrap(executable.code);

  const stage = (name: string, val: number, ctx: WriteContext) => {
    writes.push(`${ctx}:${name}=${val}`);
    next[name] = val;
  };
  const updateFn = (
    name: string,
    fn: (staged: number) => number,
    ctx: WriteContext,
  ) => {
    const val = fn(next[name]);
    writes.push(`${ctx}:update:${name}=${val}`);
    next[name] = val;
  };

  const result = new Function(
    "curr",
    "next",
    "stage",
    "updateFn",
    `"use strict";\n${unwrappedCode}`,
  )(curr, next, stage, updateFn);

  return { curr, next, result, writes, code: unwrappedCode };
}

describe("rewriteScopeAware — useState setter & zero-closure semantics", () => {
  it("supports direct setX(value) snapshot writes and setX((staged) => ...) incremental updates", () => {
    const { curr, next, result } = runCode(
      `
      setX(tick > 0 ? x + 1 : x - 1);
      setX((staged) => staged + 5);
      setY(x * 2);
      return { currX: x, nextX: next.x, nextY: next.y };
      `,
      ["x", "y", "tick"],
      { x: 10, y: 0, tick: 1 },
    );
    expect(curr.x).toBe(10);
    expect(next.x).toBe(16);
    expect(next.y).toBe(20);
    expect(result).toEqual({ currX: 10, nextX: 16, nextY: 20 });
  });

  it("matches React snapshot semantics: two setX(x + 1) overwrite, two setX(s => s + 1) accumulate", () => {
    const overwrite = runCode(
      `
      setX(x + 1);
      setX(x + 1);
      `,
      ["x"],
      { x: 10 },
    );
    expect(overwrite.curr.x).toBe(10);
    expect(overwrite.next.x).toBe(11);

    const accumulate = runCode(
      `
      setX((s) => s + 1);
      setX((s) => s + 1);
      `,
      ["x"],
      { x: 10 },
    );
    expect(accumulate.curr.x).toBe(10);
    expect(accumulate.next.x).toBe(12);
  });

  it("supports expression-body arrow callbacks and single-statement if branches", () => {
    const res1 = rewrite(`if (tick > 0) setX(1);`, ["x", "tick"]);
    expect(res1.code).toContain("stage_x(row, 1)");

    const res2 = rewrite(`const onClick = () => setX(x + 1);`, ["x"]);
    expect(res2.code).toContain("extStage_x(id, gen, col_x[row] + 1)");
    expect(res2.writes.get("x")).toEqual(new Set(["external"]));

    const res3 = rewrite(
      `const onInc = () => setX((staged) => staged + 1);`,
      ["x"],
    );
    expect(res3.code).toContain("extUpdate_x(id, gen, (staged) => staged + 1)");
  });

  it("forbids passing or storing state setters as first-class values (zero-closure)", () => {
    expect(() => rewrite(`const fn = setX;`, ["x"])).toThrow(
      /can only be called directly/,
    );
    expect(() => rewrite(`register(setX);`, ["x"])).toThrow(
      /can only be called directly/,
    );
    expect(() => rewrite(`const obj = { setX };`, ["x"])).toThrow(
      /can only be called directly/,
    );
    expect(() => rewrite(`const arr = [setX];`, ["x"])).toThrow(
      /can only be called directly/,
    );
    expect(() => rewrite(`setX = () => {};`, ["x"])).toThrow(
      /can only be called directly/,
    );
    expect(() => rewrite(`setX.bind(null);`, ["x"])).toThrow(
      /can only be called directly/,
    );
  });

  it("rejects wrong arity or spread arguments on setter calls", () => {
    expect(() => rewrite(`setX();`, ["x"])).toThrow(/exactly 1 argument/);
    expect(() => rewrite(`setX(1, 2);`, ["x"])).toThrow(/exactly 1 argument/);
    expect(() => rewrite(`setX(...args);`, ["x"])).toThrow(/spread/);
  });

  it("enforces nextPolicy for init, memo/cleanup/template, and direct mutations", () => {
    // init policy: forbids top-level setter call, allows registering callbacks
    expect(() =>
      rewrite(`setX(1);`, ["x"], { nextPolicy: "init" }),
    ).toThrow(/component initialization/);

    const initCb = rewrite(
      `const timer = setInterval(() => { setX(x + 1); }, 1000);`,
      ["x"],
      { nextPolicy: "init" },
    );
    expect(initCb.code).toContain("extStage_x");

    // readonly policy (memo/cleanup/template): forbids setter at any depth
    expect(() =>
      rewrite(`setX(1);`, ["x"], {
        nextPolicy: "readonly",
        nextPolicyContext: "useMemo",
      }),
    ).toThrow(/useMemo/);

    expect(() =>
      rewrite(`const f = () => { setX(1); };`, ["x"], {
        nextPolicy: "readonly",
        nextPolicyContext: "Cleanup",
      }),
    ).toThrow(/Cleanup/);

    expect(() =>
      rewrite(`setX((s) => s + 1);`, ["x"], {
        nextPolicy: "readonly",
        nextPolicyContext: "Cleanup",
      }),
    ).toThrow(/Cleanup/);
  });

  it("rejects direct mutations of reactive state variables", () => {
    expect(() => rewrite(`x = 1;`, ["x"])).toThrow(/Cannot assign directly/);
    expect(() => rewrite(`x++;`, ["x"])).toThrow(/Cannot update reactive/);
    expect(() => rewrite(`[x] = [1];`, ["x"])).toThrow(/destructuring/);
    expect(() => rewrite(`for (x of [1]) {}`, ["x"])).toThrow(
      /loop assignment target/,
    );
  });
});

describe("rewriteScopeAware — lexical scope & shadowing", () => {
  it("handles function params, arrow params, nested functions, named FunctionExpression, and ClassExpression", () => {
    const { next, result } = runCode(
      `
      function clamp(x) { return x < 0 ? 0 : x; }
      const addY = (x) => x + y;
      const fact = function x(n) { return n <= 1 ? 1 : n * x(n - 1); };
      const C = class x { static tag() { return typeof x; } };
      const shadowSetter = (setX) => setX;
      setX(clamp(-5));
      return [addY(5), fact(4), C.tag(), shadowSetter(77), x];
      `,
      ["x", "y"],
      { x: 100, y: 10 },
    );
    expect(next.x).toBe(0);
    expect(result).toEqual([15, 24, "function", 77, 100]);
  });

  it("handles hoisted var, catch binding, switch lexical bindings, and object shorthand", () => {
    const { result } = runCode(
      `
      let caught = 0;
      try { throw 7; } catch (x) { caught = x; }
      let sw = 0;
      switch (x) {
        case 42:
          let x = 99;
          sw = x;
          break;
      }
      const obj = { x };
      return { caught, sw, obj };
      `,
      ["x"],
      { x: 42 },
    );
    expect(result).toEqual({ caught: 7, sw: 99, obj: { x: 42 } });
  });
});
