import { describe, expect, it } from "vitest";
import {
  extractMemberAccess,
  extractStaticLiteral,
  findMemberCall,
  hasTopLevelReturn,
  isAtomicExpression,
  parseSnippetWithOxc,
} from "../ast.ts";
import { parseTsxToIR } from "../parse.ts";

describe("@levia/compiler: TSX Parser -> ComponentIR", () => {
  it("parses useState, useMemo (1-arg), useEffect, useList, useResource, <If>, and <List>", () => {
    const source = `
      import {
        useState,
        useMemo,
        useEffect,
        useList,
        useResource,
        If,
        List,
        type Reactive,
        type bool,
        type f32,
        type i32,
      } from "levia-js";

      type Item = { x: f32 };

      export function Demo(props: { start: Reactive<i32>; initial: i32 }) {
        const [count, setCount] = useState<i32>(props.start);
        const [constant] = useState<i32>(42);
        const even = useMemo<bool>(() => count % 2 === 0);
        const list = useList<Item>([{ x: 1 }]);

        useEffect(() => {
          setCount(count + 1);
        }, [props.start]);

        const handle = useResource(
          () => ({ id: count }),
          (res) => {
            console.log(res.id, count, constant);
          },
        );

        return (
          <>
            <host count={count} onClick={() => setCount(count + 1)} />
            <If when={even} else={<host kind="odd" />}>
              <host kind="even" />
            </If>
            <List of={list}>
              {(item) => <host x={item.x} />}
            </List>
          </>
        );
      }
    `;

    const irs = parseTsxToIR(source, "Demo.tsx");
    expect(irs).toHaveLength(1);
    const ir = irs[0];
    expect(ir.name).toBe("Demo");
    expect(ir.propsParam).toBe("props");
    expect(ir.propTypes?.start).toEqual({
      name: "start",
      kind: "reactive",
      scalarType: "i32",
    });
    expect(ir.propTypes?.initial).toEqual({
      name: "initial",
      kind: "plain",
      scalarType: "i32",
    });
    expect(ir.atomics).toMatchObject([
      { name: "count", setterName: "setCount", type: "i32", initExpr: "props.start" },
      { name: "constant", type: "i32", initExpr: "42" },
    ]);
    expect(ir.memos).toMatchObject([{ name: "even", type: "bool", expr: "count % 2 === 0", deps: [] }]);
    expect(ir.effects).toHaveLength(1);
    expect(ir.effects[0].deps).toEqual(["props.start"]);
    expect(ir.lists).toHaveLength(1);
    expect(ir.lists![0].fields).toEqual([{ name: "x", type: "f32" }]);
    expect(ir.resources).toHaveLength(1);
    expect(ir.resources![0].name).toBe("handle");
    expect(ir.resources![0].disposeParam).toBe("res");
    expect(ir.branches).toHaveLength(1);
    expect(ir.branches![0].hasAlternate).toBe(true);
    expect(ir.loops).toHaveLength(1);
    expect(ir.loops![0].itemName).toBe("item");
  });

  it("rejects invalid useState destructuring, early return, nested hooks, StateSetter<T> props, and dynamic JSX", () => {
    expect(() =>
      parseTsxToIR(
        `
        import { useState, type i32 } from "levia-js";
        export function BadDestructure() {
          const x = useState<i32>(0);
          return <host />;
        }
        `,
        "BadDestructure.tsx",
      ),
    ).toThrow(/must be destructured as \[value, setValue\]/);

    expect(() =>
      parseTsxToIR(
        `
        import { useState, type i32 } from "levia-js";
        export function SameName() {
          const [x, x] = useState<i32>(0);
          return <host />;
        }
        `,
        "SameName.tsx",
      ),
    ).toThrow(/cannot share the same name/);

    expect(() =>
      parseTsxToIR(
        `
        export function Early(props: { hide: boolean }) {
          if (props.hide) return null;
          return <host />;
        }
        `,
        "Early.tsx",
      ),
    ).toThrow(/early return/i);

    expect(() =>
      parseTsxToIR(
        `
        import { useState, type i32 } from "levia-js";
        export function Nested(props: { ok: boolean }) {
          if (props.ok) { const [x, setX] = useState<i32>(0); }
          return <host />;
        }
        `,
        "Nested.tsx",
      ),
    ).toThrow(/Rules of Hooks/);

    expect(() =>
      parseTsxToIR(
        `
        import { type Source, type i32 } from "levia-js";
        export function BadProp(props: { x: Source<i32> }) {
          return <host />;
        }
        `,
        "BadProp.tsx",
      ),
    ).toThrow(/props are forbidden/);

    expect(() =>
      parseTsxToIR(
        `
        export function BadJsx(props: { ok: boolean }) {
          return <>{props.ok && <host />}</>;
        }
        `,
        "BadJsx.tsx",
      ),
    ).toThrow(/Use <If/);
  });

  it("rejects setter in useEffect dependency array and empty dependency arrays", () => {
    expect(() =>
      parseTsxToIR(
        `
        import { useState, useEffect, type i32 } from "levia-js";
        export function BadDep() {
          const [x, setX] = useState<i32>(0);
          useEffect(() => {}, [setX]);
          return <host />;
        }
        `,
        "BadDep.tsx",
      ),
    ).toThrow(/Unknown dependency "setX"/);

    expect(() =>
      parseTsxToIR(
        `
        import { useEffect } from "levia-js";
        export function EmptyDep() {
          useEffect(() => {}, []);
          return <host />;
        }
        `,
        "EmptyDep.tsx",
      ),
    ).toThrow(/non-empty/);
  });

  it("extracts static literals and detects atomic expressions via AST across edge cases", () => {
    expect(extractStaticLiteral('("hello (world")')).toBe("hello (world");
    expect(extractStaticLiteral(`'it\\'s "ok" )('`)).toBe(`it's "ok" )(`);
    expect(extractStaticLiteral('((("run")))')).toBe("run");
    expect(extractStaticLiteral("`static (template)`")).toBe("static (template)");
    expect(extractStaticLiteral("(true)")).toBe(true);
    expect(extractStaticLiteral("false")).toBe(false);

    expect(extractStaticLiteral('("a") + ("b")')).toBeNull();
    expect(extractStaticLiteral("`hi ${name}`")).toBeNull();
    expect(extractStaticLiteral("foo")).toBeNull();
    expect(extractStaticLiteral("123")).toBeNull();

    expect(isAtomicExpression("foo")).toBe(true);
    expect(isAtomicExpression("props.title")).toBe(true);
    expect(isAtomicExpression('"hello (world"')).toBe(true);
    expect(isAtomicExpression(`'it\\'s ok'`)).toBe(true);
    expect(isAtomicExpression("`plain`")).toBe(true);
    expect(isAtomicExpression("42")).toBe(true);
    expect(isAtomicExpression("true")).toBe(true);
    expect(isAtomicExpression('("a") + ("b")')).toBe(false);
    expect(isAtomicExpression("a + b")).toBe(false);
    expect(isAtomicExpression("cond ? a : b")).toBe(false);
    expect(isAtomicExpression("`hi ${x}`")).toBe(false);

    expect(hasTopLevelReturn(parseSnippetWithOxc("if (ok) return;", "body").ast)).toBe(true);
    expect(
      hasTopLevelReturn(
        parseSnippetWithOxc(`const msg = "return 1"; /* return */ const f = () => { return 2; };`, "body").ast,
      ),
    ).toBe(false);

    expect(extractMemberAccess("rows.remove")).toEqual({ object: "rows", property: "remove" });
    expect(extractMemberAccess("(rows.remove)")).toEqual({ object: "rows", property: "remove" });
    expect(extractMemberAccess("rows.remove()")).toBeNull();
    expect(extractMemberAccess('rows["remove"]')).toBeNull();

    const mutating = new Set(["onMutate"]);
    expect(
      findMemberCall(`/* props.onMutate() */ console.log("props.onMutate()");`, "props", mutating),
    ).toBeNull();
    expect(findMemberCall(`props.onMutate(1);`, "props", mutating)).toBe("onMutate");
  });
});
