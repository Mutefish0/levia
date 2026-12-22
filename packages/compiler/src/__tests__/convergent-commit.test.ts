import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { loadSource } from "./compiled-module.ts";

describe("Levia Convergent Commit: Multi-Pass Microtask Convergence & Deduplicated Host Commit", () => {
  it("merges multi-pass host updates into a single commit (1 beginCommit/endCommit pair) without losing Pass 1 changes", () => {
    let beginCount = 0;
    let endCount = 0;
    const propWrites: string[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, unknown>, removed: false }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k === "a" || k === "b") propWrites.push(`${k}=${v}`);
      },
      removeHost: (h) => {
        h.removed = true;
      },
      beginCommit: () => {
        beginCount++;
      },
      endCommit: () => {
        endCount++;
      },
    });

    try {
      const mod = loadSource(`
        import { useSource, useEffect, type i32 } from "levia-js";

        export function CascadeHost() {
          const a = useSource<i32>(0);
          const b = useSource<i32>(0);

          useEffect(() => {
            if (a > 0) b.next = a * 10;
          }, [a]);

          return (
            <host
              a={a}
              b={b}
              onTrigger={(v: number) => { a.next = v; }}
            />
          );
        }
      `);

      const host = mod.CascadeHost();
      expect(host.props.a).toBe(0);
      expect(host.props.b).toBe(0);
      propWrites.length = 0;
      beginCount = 0;
      endCount = 0;

      // Step Pass 1 only via flushPass(): a=3, b.next=30 staged -> NOT converged yet -> NO commit!
      host.props.onTrigger(3);
      runtime.flushPass();
      expect(beginCount).toBe(0);
      expect(endCount).toBe(0);
      expect(propWrites).toEqual([]);
      expect(host.props.a).toBe(0);
      expect(host.props.b).toBe(0);

      // Step Pass 2 via flushPass(): b=30 commits -> converged -> SINGLE commit updates BOTH a and b!
      runtime.flushPass();
      expect(beginCount).toBe(1);
      expect(endCount).toBe(1);
      expect(propWrites).toEqual(["a=3", "b=30"]);
      expect(host.props.a).toBe(3);
      expect(host.props.b).toBe(30);

      // Next round using full flush(): converges in one call with 1 commit pair
      propWrites.length = 0;
      beginCount = 0;
      endCount = 0;
      host.props.onTrigger(5);
      runtime.flush();
      expect(beginCount).toBe(1);
      expect(endCount).toBe(1);
      expect(propWrites).toEqual(["a=5", "b=50"]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("suppresses setHostProp completely on cross-pass 1 -> 2 -> 1 round-trip revert", () => {
    let beginCount = 0;
    const propWrites: string[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, unknown> }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k === "val") propWrites.push(`${k}=${v}`);
      },
      removeHost: () => {},
      beginCommit: () => {
        beginCount++;
      },
      endCommit: () => {},
    });

    try {
      const mod = loadSource(`
        import { useSource, useEffect, type i32 } from "levia-js";

        export function Pulse() {
          const v = useSource<i32>(1);

          useEffect(() => {
            if (v === 2) v.next = 1;
          }, [v]);

          return <host val={v} onPulse={() => { v.next = 2; }} />;
        }
      `);

      const host = mod.Pulse();
      expect(propWrites).toEqual(["val=1"]);
      propWrites.length = 0;
      beginCount = 0;

      // Pass 1: v=2 (stages v.next=1), Pass 2: v=1 -> final value === last committed (1) -> 0 setHostProp!
      host.props.onPulse();
      runtime.flush();
      expect(beginCount).toBe(1);
      expect(propWrites).toEqual([]);
      expect(host.props.val).toBe(1);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("suppresses setHostProp when composite expression evaluates to the same final value (a+b stays 11)", () => {
    const propWrites: number[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, unknown> }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k === "sum") propWrites.push(v as number);
      },
      removeHost: () => {},
    });

    try {
      const mod = loadSource(`
        import { useSource, type i32 } from "levia-js";

        export function SumHost() {
          const a = useSource<i32>(1);
          const b = useSource<i32>(10);

          return (
            <host
              sum={a + b}
              onShiftSameSum={() => {
                a.next = 2;
                b.next = 9;
              }}
              onChangeSum={() => {
                a.next = 5;
              }}
            />
          );
        }
      `);

      const host = mod.SumHost();
      expect(propWrites).toEqual([11]);
      propWrites.length = 0;

      // a: 1->2, b: 10->9 -> sum is still 11 -> 0 setHostProp!
      host.props.onShiftSameSum();
      runtime.flush();
      expect(propWrites).toEqual([]);

      // a: 2->5 -> sum becomes 14 -> 1 setHostProp
      host.props.onChangeSum();
      runtime.flush();
      expect(propWrites).toEqual([14]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("runs <If> branch cleanup, host removal, and generation bump even when Pass 2 follows branch exit", () => {
    const events: string[] = [];
    const childHosts: any[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, any>, removed: false }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k === "kind" && v === "branch" && !childHosts.includes(h)) {
          childHosts.push(h);
        }
      },
      removeHost: (h) => {
        h.removed = true;
        events.push("remove:" + h.props.kind);
      },
    });

    try {
      const mod = loadSource(`
        import { useSource, useEffect, useResource, If, type bool, type i32 } from "levia-js";

        function Branch(props: { log: (s: string) => void; onBumpVal: () => void }) {
          useResource(() => {}, () => props.log("cleanup:branch"));
          return <host kind="branch" onAct={() => props.onBumpVal()} />;
        }

        export function App(props: { log: (s: string) => void }) {
          const show = useSource<bool>(true);
          const other = useSource<i32>(0);
          const val = useSource<i32>(0);

          // Trigger Pass 2 whenever show becomes false
          useEffect(() => {
            if (!show) other.next = other + 1;
          }, [show]);

          return (
            <>
              <host
                kind="root"
                val={val}
                onHide={() => { show.next = false; }}
                onShow={() => { show.next = true; }}
              />
              <If when={show}>
                <Branch log={props.log} onBumpVal={() => { val.next = val + 1; }} />
              </If>
            </>
          );
        }
      `);

      const root = mod.App({ log: (s: string) => events.push(s) });
      expect(childHosts.length).toBe(1);
      const staleAct = childHosts[0].props.onAct as () => void;

      // Hide branch -> Pass 1 exits branch & stages other.next -> Pass 2 converges
      root.props.onHide();
      runtime.flush();

      // Host removed BEFORE cleanup, cleanup ran once, stale callback dropped!
      expect(events).toEqual(["remove:branch", "cleanup:branch"]);
      expect(childHosts[0].removed).toBe(true);

      // Remount branch and invoke stale callback from before exit: MUST be ignored!
      root.props.onShow();
      runtime.flush();
      expect(childHosts.length).toBe(2);

      staleAct();
      runtime.flush();
      expect(root.props.val).toBe(0);

      // Fresh callback works
      childHosts[1].props.onAct();
      runtime.flush();
      expect(root.props.val).toBe(1);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("handles <If> branch true -> false -> true flip within a single convergence cycle cleanly", () => {
    const events: string[] = [];
    let hostSeq = 0;
    const branchHosts: any[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ id: ++hostSeq, props: {} as Record<string, any>, removed: false }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k === "kind" && v === "inner" && !branchHosts.includes(h)) {
          branchHosts.push(h);
        }
      },
      removeHost: (h) => {
        h.removed = true;
        events.push("remove#" + h.id);
      },
    });

    try {
      const mod = loadSource(`
        import { useSource, useEffect, useResource, If, type bool, type i32 } from "levia-js";

        function Inner(props: { log: (s: string) => void; onInc: () => void }) {
          const local = useSource<i32>(10);
          useResource(
            () => {
              props.log("mount:inner");
            },
            () => props.log("clean:inner:" + local),
          );
          return (
            <host
              kind="inner"
              local={local}
              onBumpLocal={() => { local.next = local + 1; }}
              onIncParent={() => props.onInc()}
            />
          );
        }

        export function App(props: { log: (s: string) => void }) {
          const show = useSource<bool>(true);
          const count = useSource<i32>(0);

          // Automatically bounce false back to true in Pass 2!
          useEffect(() => {
            if (!show) show.next = true;
          }, [show]);

          return (
            <>
              <host kind="root" count={count} onBounce={() => { show.next = false; }} />
              <If when={show}>
                <Inner log={props.log} onInc={() => { count.next = count + 1; }} />
              </If>
            </>
          );
        }
      `);

      const root = mod.App({ log: (s: string) => events.push(s) });
      expect(events).toEqual(["mount:inner"]);
      expect(branchHosts.length).toBe(1);
      const firstHost = branchHosts[0];
      const staleInc = firstHost.props.onIncParent as () => void;

      // Mutate inner local to 11 so we can verify remount resets it back to 10
      firstHost.props.onBumpLocal();
      runtime.flush();
      expect(firstHost.props.local).toBe(11);

      events.length = 0;

      // Single flush: Pass 1 exits (true->false, schedules show.next=true), Pass 2 re-enters (false->true)
      root.props.onBounce();
      runtime.flush();

      // Old host removed, new host created with fresh local=10, old cleanup ran once at convergence!
      expect(firstHost.removed).toBe(true);
      expect(branchHosts.length).toBe(2);
      expect(branchHosts[1].removed).toBe(false);
      expect(branchHosts[1].props.local).toBe(10);
      expect(events).toEqual(["mount:inner", `remove#${firstHost.id}`, "clean:inner:10"]);

      // Old callback from before bounce must be dropped by bumped generation
      staleInc();
      runtime.flush();
      expect(root.props.count).toBe(0);

      // New callback works
      branchHosts[1].props.onIncParent();
      runtime.flush();
      expect(root.props.count).toBe(1);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("handles cross-pass <List> clear() + add() and remove() + Pass 2 update cleanly", () => {
    const cleanups: number[] = [];
    const removedVals: number[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, any>, removed: false }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
      },
      removeHost: (h) => {
        h.removed = true;
        if (h.props.v !== undefined) removedVals.push(h.props.v);
      },
    });

    try {
      const mod = loadSource(`
        import { useSource, useEffect, useList, useResource, List, type Reactive, type i32 } from "levia-js";

        type Item = { v: i32 };

        function Row(props: { v: i32; tick: Reactive<i32>; onClean: (v: number) => void }) {
          useResource(() => {}, () => props.onClean(props.v));
          return <host v={props.v} tick={props.tick} />;
        }

        export function App(props: { onClean: (v: number) => void }) {
          const phase = useSource<i32>(0);
          const tick = useSource<i32>(0);
          const list = useList<Item>([{ v: 1 }, { v: 2 }]);

          useEffect(() => {
            if (phase === 1) {
              list.clear();
              phase.next = 2;
            } else if (phase === 2) {
              list.add({ v: 99 });
              tick.next = 7;
            }
          }, [phase]);

          return (
            <>
              <host onResetAndAdd={() => { phase.next = 1; }} />
              <List of={list}>
                {(it) => <Row v={it.v} tick={tick} onClean={props.onClean} />}
              </List>
            </>
          );
        }
      `);

      const root = mod.App({ onClean: (v: number) => cleanups.push(v) });
      expect(mod.App_List0_Table.count).toBe(2);

      // Multi-pass: Pass 1 (phase=1 -> clear + phase.next=2), Pass 2 (clear applied + phase=2 -> add(99) + tick.next=7), Pass 3 (add(99) & tick=7 -> converge)
      root.props.onResetAndAdd();
      runtime.flush();

      expect(removedVals.slice().sort()).toEqual([1, 2]);
      expect(cleanups.slice().sort()).toEqual([1, 2]);
      expect(mod.App_List0_Table.count).toBe(1);
      expect(mod.App_List0_Table.cols.c0_host0[0].props.v).toBe(99);
      expect(mod.App_List0_Table.cols.c0_host0[0].props.tick).toBe(7);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("handles > 32 dynamic host props on a single table without bitmask collision", () => {
    const COUNT = 35;
    const decls = Array.from(
      { length: COUNT },
      (_, i) => `const p${i} = useSource<i32>(${i});`,
    ).join("\n");
    const bindings = Array.from(
      { length: COUNT },
      (_, i) => `k${i}={p${i}}`,
    ).join(" ");
    const setters = [0, 31, 32, 34]
      .map((i) => `onSet${i}={(v: number) => { p${i}.next = v; }}`)
      .join(" ");

    const writes: string[] = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, any> }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k.startsWith("k")) writes.push(`${k}=${v}`);
      },
      removeHost: () => {},
    });

    try {
      const mod = loadSource(`
        import { useSource, type i32 } from "levia-js";
        export function WideHost() {
          ${decls}
          return <host ${bindings} ${setters} />;
        }
      `);

      const host = mod.WideHost();
      expect(host.props.k0).toBe(0);
      expect(host.props.k31).toBe(31);
      expect(host.props.k32).toBe(32);
      expect(host.props.k34).toBe(34);
      writes.length = 0;

      // Update prop 32 (must NOT collide with prop 0)
      host.props.onSet32(320);
      runtime.flush();
      expect(writes).toEqual(["k32=320"]);
      writes.length = 0;

      // Update prop 31 (sign bit) & prop 34 together
      host.props.onSet31(310);
      host.props.onSet34(340);
      runtime.flush();
      expect(writes).toEqual(["k31=310", "k34=340"]);
      writes.length = 0;

      // Update prop 0 only
      host.props.onSet0(9);
      runtime.flush();
      expect(writes).toEqual(["k0=9"]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });

  it("converges multi-pass updates via real microtask queue with 1 commit and guards against infinite loops", async () => {
    let beginCount = 0;
    const writes: string[] = [];

    const prevAdapter = runtime.setHostAdapter({
      createHost: () => ({ props: {} as Record<string, any> }),
      setHostProp: (h, k, v) => {
        h.props[k] = v;
        if (k === "a" || k === "b") writes.push(`${k}=${v}`);
      },
      removeHost: () => {},
      beginCommit: () => {
        beginCount++;
      },
      endCommit: () => {},
    });

    try {
      const mod = loadSource(`
        import { useSource, useEffect, type i32 } from "levia-js";

        export function AsyncCascade() {
          const a = useSource<i32>(0);
          const b = useSource<i32>(0);
          useEffect(() => {
            if (a > 0) b.next = a + 100;
          }, [a]);
          return <host a={a} b={b} onGo={(v: number) => { a.next = v; }} />;
        }
      `);

      const host = mod.AsyncCascade();
      writes.length = 0;
      beginCount = 0;

      host.props.onGo(7);
      await new Promise((r) => setTimeout(r, 0));
      expect(beginCount).toBe(1);
      expect(writes).toEqual(["a=7", "b=107"]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }

    // Infinite loop guard
    const inf = loadSource(`
      import { useSource, useEffect, type i32 } from "levia-js";
      export function Inf() {
        const x = useSource<i32>(0);
        useEffect(() => {
          if (x > 0) x.next = x + 1;
        }, [x]);
        return <host x={x} onStart={() => { x.next = 1; }} />;
      }
    `);
    const infHost = inf.Inf();
    infHost.props.onStart();
    expect(() => runtime.flush()).toThrow(/Maximum reactive pass depth/);
  });
});
