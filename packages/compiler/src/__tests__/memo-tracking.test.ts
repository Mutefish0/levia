import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { loadSource } from "./compiled-module.ts";

describe("Levia Design 4.2.1: Memo Semantic Dependency Tracking", () => {
  it("tracks dependencies across multi-level helper function call chains", () => {
    const mod = loadSource(`
      import { useSource, useMemo, type i32 } from "levia-js";

      export function Calc() {
        const a = useSource<i32>(1);
        const b = useSource<i32>(2);

        function readA() {
          return a * 10;
        }
        const combine = () => readA() + b;

        const total = useMemo<i32>(() => combine());

        return (
          <host
            total={total}
            onSetA={(v: number) => { a.next = v; }}
            onSetB={(v: number) => { b.next = v; }}
          />
        );
      }
    `);

    const host = mod.Calc();
    expect(host.props.total).toBe(12);

    host.props.onSetA(3);
    runtime.flush();
    expect(host.props.total).toBe(32);

    host.props.onSetB(5);
    runtime.flush();
    expect(host.props.total).toBe(35);
  });

  it("respects lexical shadowing in helper functions and deduplicates repeated reads", () => {
    let runs = 0;
    const mod = loadSource(`
      import { useSource, useMemo, type i32 } from "levia-js";

      export function Shadow(props: { onRun: () => void }) {
        const a = useSource<i32>(1);
        const b = useSource<i32>(10);

        function helper(a: number) {
          // parameter 'a' shadows reactive 'a'; only reads reactive 'b'
          return a + b + b;
        }

        const res = useMemo<i32>(() => {
          props.onRun();
          return helper(5);
        });

        return (
          <host
            res={res}
            onSetA={(v: number) => { a.next = v; }}
            onSetB={(v: number) => { b.next = v; }}
          />
        );
      }
    `);

    const host = mod.Shadow({ onRun: () => { runs++; } });
    expect(host.props.res).toBe(25);
    expect(runs).toBe(1);

    // Changing shadowed 'a' must NOT recompute res
    host.props.onSetA(999);
    runtime.flush();
    expect(runs).toBe(1);
    expect(host.props.res).toBe(25);

    // Changing 'b' recomputes res once
    host.props.onSetB(20);
    runtime.flush();
    expect(runs).toBe(2);
    expect(host.props.res).toBe(45);
  });

  it("stops dependency tracking at upstream Memo result: skips downstream recompute when Memo value is unchanged", () => {
    let downstreamRuns = 0;
    const mod = loadSource(`
      import { useSource, useMemo, type i32 } from "levia-js";

      export function Chain(props: { onDownstream: () => void }) {
        const n = useSource<i32>(2);
        const parity = useMemo<i32>(() => n % 2);
        const label = useMemo<i32>(() => {
          props.onDownstream();
          return parity * 100;
        });

        return <host label={label} onSetN={(v: number) => { n.next = v; }} />;
      }
    `);

    const host = mod.Chain({ onDownstream: () => { downstreamRuns++; } });
    expect(host.props.label).toBe(0);
    expect(downstreamRuns).toBe(1);

    // 2 -> 4: n changed, parity stays 0 -> downstream memo skips recompute!
    host.props.onSetN(4);
    runtime.flush();
    expect(host.props.label).toBe(0);
    expect(downstreamRuns).toBe(1);

    // 4 -> 5: parity changes 0 -> 1 -> downstream memo recomputes
    host.props.onSetN(5);
    runtime.flush();
    expect(host.props.label).toBe(100);
    expect(downstreamRuns).toBe(2);
  });

  it("rejects indirect .next read/write or .update inside helper functions called by useMemo", () => {
    const indirectWrite = `
      import { useSource, useMemo, type i32 } from "levia-js";

      export function BadWrite() {
        const a = useSource<i32>(1);
        function sneaky() {
          a.next = 2;
          return a;
        }
        const m = useMemo<i32>(() => sneaky());
        return <host m={m} />;
      }
    `;
    expect(() => compile(indirectWrite, "BadWrite.tsrx")).toThrow(/\.next|useMemo/);

    const indirectUpdate = `
      import { useSource, useMemo, type i32 } from "levia-js";

      export function BadUpdate() {
        const a = useSource<i32>(1);
        function sneaky() {
          a.update((p) => p + 1);
          return a;
        }
        const m = useMemo<i32>(() => sneaky());
        return <host m={m} />;
      }
    `;
    expect(() => compile(indirectUpdate, "BadUpdate.tsrx")).toThrow(/\.next|\.update|useMemo/);
  });

  it("rejects 2-argument useMemo(fn, deps)", () => {
    const legacyMemo = `
      import { useSource, useMemo, type i32 } from "levia-js";

      export function OldMemo() {
        const a = useSource<i32>(1);
        const m = useMemo<i32>(() => a * 2, [a]);
        return <host m={m} />;
      }
    `;
    expect(() => compile(legacyMemo, "OldMemo.tsrx")).toThrow(/1 argument/);
  });
});
