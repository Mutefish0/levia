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

function makeTestOptions(
  reactiveVars: string[],
  overrides: Partial<ReactiveRewriteOptions> = {},
): ReactiveRewriteOptions {
  return {
    reactiveVars: new Set(reactiveVars),
    initialWriteContext: "pipeline",
    emitRead: (name) => `col_${name}[row]`,
    emitReadNext: (name) => `col_${name}_next[row]`,
    emitAssign: (name, op, rhs, ctx) => {
      const next =
        op === "=" ? rhs : `col_${name}_next[row] ${op.slice(0, -1)} (${rhs})`;
      return ctx === "pipeline"
        ? `stage_${name}(row, ${next})`
        : `extStage_${name}(id, gen, ${next})`;
    },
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
      emitReadNext: (name) => `next.${name}`,
      emitAssign: (name, op, rhs, ctx) => {
        const expr =
          op === "=" ? rhs : `next.${name} ${op.slice(0, -1)} (${rhs})`;
        return `stage("${name}", ${expr}, "${ctx}")`;
      },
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
    fn: (prev: number) => number,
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

describe("rewriteScopeAware — Design 2.2 .next statement & block permissions", () => {
  it("allows standalone assignment, reading .next in same & inner blocks, while current x stays unchanged", () => {
    const { curr, next, result } = runCode(
      `
      x.next = tick > 0 ? x + 1 : x - 1;
      y.next = x.next * 2;
      {
        x.next = x.next + 1;
        x.next += 5;
      }
      return { currX: x, nextX: x.next, nextY: y.next };
      `,
      ["x", "y", "tick"],
      { x: 10, y: 0, tick: 1 },
    );
    expect(curr.x).toBe(10);
    expect(next.x).toBe(17);
    expect(next.y).toBe(22);
    expect(result).toEqual({ currX: 10, nextX: 17, nextY: 22 });
  });

  it("allows single-statement unbraced if branch write without leaking permission", () => {
    const res = rewrite(`if (tick > 0) x.next = 1;`, ["x", "tick"]);
    expect(res.code).toContain("stage_x(row, 1)");

    expect(() =>
      rewrite(
        `
        if (tick > 0) x.next = 1;
        const v = x.next;
        `,
        ["x", "tick"],
      ),
    ).toThrow(/Cannot read "x\.next"/);
  });

  it("rejects non-standalone .next assignments (short-circuit, ternary, call arg, var init)", () => {
    expect(() => rewrite(`tick > 0 && (x.next = 1);`, ["x", "tick"])).toThrow(
      /standalone statement/,
    );
    expect(() =>
      rewrite(`tick > 0 ? (x.next = 1) : null;`, ["x", "tick"]),
    ).toThrow(/standalone statement/);
    expect(() => rewrite(`foo(x.next = 1);`, ["x"])).toThrow(
      /standalone statement/,
    );
    expect(() => rewrite(`const v = (x.next = 1);`, ["x"])).toThrow(
      /standalone statement/,
    );
    // Subsequent embedded assignment is also forbidden even after permission is granted
    expect(() =>
      rewrite(
        `
        x.next = 1;
        foo(x.next = 2);
        `,
        ["x"],
      ),
    ).toThrow(/standalone statement/);
  });

  it("rejects reading .next before assignment, on RHS of first assignment, and via x.next++ or first x.next +=", () => {
    expect(() => rewrite(`const a = x.next;`, ["x"])).toThrow(
      /Cannot read "x\.next"/,
    );
    expect(() => rewrite(`x.next = x.next + 1;`, ["x"])).toThrow(
      /Cannot read "x\.next"/,
    );
    expect(() => rewrite(`x.next++;`, ["x"])).toThrow(/Update expression/);
    expect(() => rewrite(`++x.next;`, ["x"])).toThrow(/Update expression/);
    expect(() => rewrite(`x.next += 1;`, ["x"])).toThrow(
      /Cannot use "x\.next \+=/,
    );
  });

  it("does not merge branch permissions (if only, if+else, early return)", () => {
    expect(() =>
      rewrite(
        `
        if (tick > 0) { x.next = 1; }
        const v = x.next;
        `,
        ["x", "tick"],
      ),
    ).toThrow(/Cannot read "x\.next"/);

    expect(() =>
      rewrite(
        `
        if (tick > 0) { x.next = 1; } else { x.next = 2; }
        const v = x.next;
        `,
        ["x", "tick"],
      ),
    ).toThrow(/Cannot read "x\.next"/);

    expect(() =>
      rewrite(
        `
        if (tick > 0) { x.next = 1; } else { return; }
        const v = x.next;
        `,
        ["x", "tick"],
      ),
    ).toThrow(/Cannot read "x\.next"/);
  });

  it("does not inherit .next read permission into nested callbacks", () => {
    expect(() =>
      rewrite(
        `
        x.next = 1;
        const cb = () => x.next;
        `,
        ["x"],
      ),
    ).toThrow(/Cannot read "x\.next"/);

    // Nested callback can acquire its own permission independently
    const res = rewrite(
      `
      x.next = 1;
      const cb = () => {
        x.next = 2;
        return x.next;
      };
      `,
      ["x"],
    );
    expect(res.writes.get("x")).toEqual(new Set(["pipeline", "external"]));
  });

  it("enforces nextPolicy for init, memo/cleanup/template, and readonly vars", () => {
    // init policy: forbids top-level .next, allows registering callbacks
    expect(() =>
      rewrite(`x.next = 1;`, ["x"], { nextPolicy: "init" }),
    ).toThrow(/component initialization/);

    const initCb = rewrite(
      `const timer = setInterval(() => { x.next = x + 1; }, 1000);`,
      ["x"],
      { nextPolicy: "init" },
    );
    expect(initCb.code).toContain("extStage_x");

    // readonly policy (memo/cleanup/template): forbids .next at any depth
    expect(() =>
      rewrite(`x.next = 1;`, ["x"], {
        nextPolicy: "readonly",
        nextPolicyContext: "useMemo",
      }),
    ).toThrow(/useMemo/);

    expect(() =>
      rewrite(`const f = () => { x.next = 1; };`, ["x"], {
        nextPolicy: "readonly",
        nextPolicyContext: "Cleanup",
      }),
    ).toThrow(/Cleanup/);

    // readonly reactive var (memo / atomic prop)
    expect(() =>
      rewrite(`m.next = 1;`, ["m"], { readonlyVars: new Set(["m"]) }),
    ).toThrow(/read-only/);
  });

  it("supports x.update(fn) without granting .next read permission", () => {
    const { next } = runCode(
      `
      x.update(prev => prev + 1);
      x.update(prev => prev * 2);
      `,
      ["x"],
      { x: 1 },
    );
    expect(next.x).toBe(4);

    expect(() =>
      rewrite(
        `
        x.update(prev => prev + 1);
        const v = x.next;
        `,
        ["x"],
      ),
    ).toThrow(/Cannot read "x\.next"/);

    expect(() =>
      rewrite(`x.update(prev => prev + 1);`, ["x"], {
        nextPolicy: "readonly",
        nextPolicyContext: "Cleanup",
      }),
    ).toThrow(/Cleanup/);
  });

  it("rejects legacy .$ syntax and direct mutations", () => {
    expect(() => rewrite(`x.$ = 1;`, ["x"])).toThrow(/Legacy "x\.\$"/);
    expect(() => rewrite(`x.$++;`, ["x"])).toThrow(/Legacy "x\.\$"/);
    expect(() => rewrite(`const v = x.$;`, ["x"])).toThrow(/Legacy "x\.\$"/);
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
      x.next = clamp(-5);
      return [addY(5), fact(4), C.tag(), x, x.next];
      `,
      ["x", "y"],
      { x: 100, y: 10 },
    );
    expect(next.x).toBe(0);
    expect(result).toEqual([15, 24, "function", 100, 0]);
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
      function hoisted() {
        const before = typeof x;
        var x = 1;
        return [before, x];
      }
      return { caught, sw, hoisted: hoisted(), obj: { x } };
      `,
      ["x"],
      { x: 42 },
    );
    expect(result).toEqual({
      caught: 7,
      sw: 99,
      hoisted: ["undefined", 1],
      obj: { x: 42 },
    });
  });
});
