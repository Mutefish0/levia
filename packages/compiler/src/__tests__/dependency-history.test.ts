import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { load } from "./compiled-module.ts";

describe("Levia Dependency History (Shared prev Column & Object.is Semantics)", () => {
  it("batches multiple writes before flush with last-write-wins and skips unseen 0 -> 1 -> 0 round-trips", () => {
    const runs: number[] = [];
    const mod = load(`
      const [a, setA] = useState<i32>(0);
      useEffect(() => {
        props.log(a);
      }, [a]);
      return (
        <host
          a={a}
          onWrite={(v: number) => { setA(v); }}
        />
      );
    `);

    const host = mod.Box({ log: (n: number) => runs.push(n) });
    expect(runs).toEqual([0]);

    // 0 -> 1 -> 0 before flush: Object.is(0, 0) => no update
    host.props.onWrite(1);
    host.props.onWrite(0);
    runtime.flush();
    expect(runs).toEqual([0]);

    // 0 -> 2 -> 5 before flush: last write 5 wins
    host.props.onWrite(2);
    host.props.onWrite(5);
    runtime.flush();
    expect(runs).toEqual([0, 5]);
  });

  it("tracks two dependencies per Memo when one reverts and the other changes", () => {
    const mod = load(`
      const [a, setA] = useState<i32>(1);
      const [b, setB] = useState<i32>(10);
      const sum = useMemo<i32>(() => a + b);
      return (
        <host
          sum={sum}
          onSetA={(v: number) => { setA(v); }}
          onSetB={(v: number) => { setB(v); }}
        />
      );
    `);

    const host = mod.Box();
    expect(host.props.sum).toBe(11);

    // a reverts 1 -> 2 -> 1, b changes 10 -> 20
    host.props.onSetA(2);
    host.props.onSetA(1);
    host.props.onSetB(20);
    runtime.flush();
    expect(host.props.sum).toBe(21);
  });

  it("distinguishes -0 and +0 via Object.is on f32/f64 columns", () => {
    const runs: number[] = [];
    const mod = load(`
      const [v, setV] = useState<f64>(0);
      useEffect(() => {
        props.log(Object.is(v, -0) ? -1 : 1);
      }, [v]);
      return <host onSet={(n: number) => { setV(n); }} />;
    `);

    const host = mod.Box({ log: (s: number) => runs.push(s) });
    expect(runs).toEqual([1]);

    host.props.onSet(-0);
    runtime.flush();
    expect(runs).toEqual([1, -1]);
  });
});
