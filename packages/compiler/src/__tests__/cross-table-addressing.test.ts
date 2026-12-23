import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { loadCompiled } from "./compiled-module.ts";

describe("Cross-Table Direct Addressing (__ancId O(1) & Singleton Root [0] Fast Path)", () => {
  it("eliminates multi-hop parent chains via __ancId_<k> and preserves exact values across 4 levels", () => {
    const { code } = compile(
      `
      import { createContext, useContext, useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      const GroupCtx = createContext<{ gVal: Reactive<i32>; tick: Reactive<i32> }>();

      function Leaf(props: { onRead: (v: number) => void }) {
        const { gVal, tick } = useContext(GroupCtx);
        const sum = useMemo<i32>(() => gVal * 10 + tick);
        useEffect(() => {
          props.onRead(sum);
        }, [sum]);
        return <host val={sum} />;
      }

      function Mid2(props: { onRead: (v: number) => void }) {
        const kids = useList<{ k: i32 }>([{ k: 1 }]);
        return <List of={kids}>{(k) => <Leaf onRead={props.onRead} />}</List>;
      }

      function Mid1(props: { onRead: (v: number) => void }) {
        const kids = useList<{ k: i32 }>([{ k: 1 }]);
        return <List of={kids}>{(k) => <Mid2 onRead={props.onRead} />}</List>;
      }

      function Group(props: { seed: i32; tick: Reactive<i32>; onRead: (v: number) => void }) {
        const [gVal, setGVal] = useState<i32>(props.seed);
        useEffect(() => {
          if (props.tick > 0) setGVal(gVal + 1);
        }, [props.tick]);
        const kids = useList<{ k: i32 }>([{ k: 1 }]);
        return (
          <GroupCtx.Provider gVal={gVal} tick={props.tick}>
            <List of={kids}>{(k) => <Mid1 onRead={props.onRead} />}</List>
          </GroupCtx.Provider>
        );
      }

      export function App(props: { onRead: (v: number) => void }) {
        const [tick, setTick] = useState<i32>(0);
        const groups = useList<{ seed: i32 }>([{ seed: 2 }, { seed: 5 }]);
        return (
          <host onTick={() => { setTick(tick + 1); }}>
            <List of={groups}>{(g) => <Group seed={g.seed} tick={tick} onRead={props.onRead} />}</List>
          </host>
        );
      }
      `,
      "DeepDirectAnc.tsx",
    );

    // Must emit direct ancestor foreign-key columns instead of chained __pRow1 / __pRow2 walks
    expect(code).toContain("__ancId_0");
    expect(code).toContain("__ancId_1");
    expect(code).not.toContain("__pRow1");
    expect(code).not.toContain("__pRow2");
    // Must include singleton root fast path
    expect(code).toContain("App_Table.count === 1");

    const reads: number[] = [];
    const mod = loadCompiled(code);
    const host = mod.App({ onRead: (v: number) => reads.push(v) });
    runtime.flush();
    // Initial: gVal=2,5; tick=0 -> 20, 50
    expect(reads).toEqual([20, 50]);

    reads.length = 0;
    host.props.onTick();
    runtime.flush();
    // Pass 1: tick=1, gVal=2,5 -> 21,51; Pass 2: gVal commits to 3,6 -> 31,61
    expect(reads).toEqual([21, 51, 31, 61]);

    reads.length = 0;
    host.props.onTick();
    runtime.flush();
    // Pass 1: tick=2, gVal=3,6 -> 32,62; Pass 2: gVal commits to 4,7 -> 42,72
    expect(reads).toEqual([32, 62, 42, 72]);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("remains valid after swap-remove on a non-root ancestor table and dynamic add at intermediate/leaf levels", () => {
    const { code } = compile(
      `
      import { createContext, useContext, useState, useMemo, useEffect, useResource, useList, List, type Reactive, type i32 } from "levia-js";

      const GroupCtx = createContext<{ gVal: Reactive<i32> }>();

      function Leaf(props: { tag: i32; onRead: (tag: number, v: number) => void }) {
        const { gVal } = useContext(GroupCtx);
        const out = useMemo<i32>(() => gVal * 100 + props.tag);
        useEffect(() => {
          props.onRead(props.tag, out);
        }, [out]);
        return <host />;
      }

      function Mid(props: { baseTag: i32; onRead: (tag: number, v: number) => void; onRegisterAdd: (tag: number, fn: (t: number) => void) => void }) {
        const leaves = useList<{ tag: i32 }>([{ tag: props.baseTag }]);
        useResource(
          () => {
            props.onRegisterAdd(props.baseTag, (tag: number) => {
              leaves.add({ tag });
            });
          },
          () => {},
        );
        return <List of={leaves}>{(l) => <Leaf tag={l.tag} onRead={props.onRead} />}</List>;
      }

      function Group(props: { seed: i32; bump: Reactive<i32>; onRead: (tag: number, v: number) => void; onRegisterAdd: (tag: number, fn: (t: number) => void) => void }) {
        const [gVal, setGVal] = useState<i32>(props.seed);
        useEffect(() => {
          if (props.bump > 0) setGVal(gVal + 1);
        }, [props.bump]);
        const mids = useList<{ baseTag: i32 }>([{ baseTag: props.seed }]);
        return (
          <GroupCtx.Provider gVal={gVal}>
            <List of={mids}>{(m) => <Mid baseTag={m.baseTag} onRead={props.onRead} onRegisterAdd={props.onRegisterAdd} />}</List>
          </GroupCtx.Provider>
        );
      }

      export function App(props: { onRead: (tag: number, v: number) => void; onRegisterAdd: (tag: number, fn: (t: number) => void) => void }) {
        const [bump, setBump] = useState<i32>(0);
        const groups = useList<{ seed: i32 }>([{ seed: 1 }, { seed: 2 }, { seed: 3 }]);
        return (
          <host
            onBump={() => { setBump(bump + 1); }}
            onRemoveFirst={() => {
              const first = groups.at(0);
              if (first) groups.remove(first.id);
            }}
            onAddGroup={(seed: i32) => {
              groups.add({ seed });
            }}
          >
            <List of={groups}>{(g) => <Group seed={g.seed} bump={bump} onRead={props.onRead} onRegisterAdd={props.onRegisterAdd} />}</List>
          </host>
        );
      }
      `,
      "SwapRemoveAnc.tsx",
    );

    const mod = loadCompiled(code);
    const seen = new Map<number, number>();
    const addLeafFns = new Map<number, (t: number) => void>();
    const host = mod.App({
      onRead: (tag: number, v: number) => seen.set(tag, v),
      onRegisterAdd: (baseTag: number, fn: (t: number) => void) => addLeafFns.set(baseTag, fn),
    });
    runtime.flush();
    expect(seen.get(1)).toBe(101);
    expect(seen.get(2)).toBe(202);
    expect(seen.get(3)).toBe(303);

    // Remove Group 1 -> causes Group 3 to swap-remove from row 2 into row 0!
    host.props.onRemoveFirst();
    runtime.flush();

    // Bump remaining groups (2 -> 3, 3 -> 4)
    seen.clear();
    host.props.onBump();
    runtime.flush();
    expect(seen.get(1)).toBeUndefined();
    expect(seen.get(2)).toBe(302);
    expect(seen.get(3)).toBe(403);

    // Dynamically add a new Group 7 (mount effect sees bump=1 > 0 -> gVal becomes 8 -> 807)
    seen.clear();
    host.props.onAddGroup(7);
    runtime.flush();
    expect(seen.get(7)).toBe(807);

    // Bump again -> all 3 groups (2->4, 3->5, 7->9) update accurately!
    seen.clear();
    host.props.onBump();
    runtime.flush();
    expect(seen.get(2)).toBe(402);
    expect(seen.get(3)).toBe(503);
    expect(seen.get(7)).toBe(907);

    // Dynamically add a leaf inside Group 3's Mid (which was swap-removed into row 0, gVal=5)
    seen.clear();
    addLeafFns.get(3)!(99);
    runtime.flush();
    expect(seen.get(99)).toBe(599);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("populates __ancId correctly when a guarded nested <List> inside <If> re-mounts", () => {
    const { code } = compile(
      `
      import { createContext, useContext, useState, useMemo, useEffect, useList, List, If, type Reactive, type i32, type bool } from "levia-js";

      const RootCtx = createContext<{ factor: Reactive<i32> }>();

      function Leaf(props: { v: i32; onRead: (n: number) => void }) {
        const { factor } = useContext(RootCtx);
        const prod = useMemo<i32>(() => props.v * factor);
        useEffect(() => {
          props.onRead(prod);
        }, [prod]);
        return <host />;
      }

      function BranchBox(props: { show: Reactive<bool>; onRead: (n: number) => void }) {
        const items = useList<{ v: i32 }>([{ v: 3 }, { v: 4 }]);
        return (
          <If when={props.show}>
            <List of={items}>{(it) => <Leaf v={it.v} onRead={props.onRead} />}</List>
          </If>
        );
      }

      export function App(props: { onRead: (n: number) => void }) {
        const [factor, setFactor] = useState<i32>(2);
        const [show, setShow] = useState<bool>(false);
        const boxes = useList<{ k: i32 }>([{ k: 0 }]);
        return (
          <host
            onToggle={() => { setShow(!show); }}
            onSetFactor={(n: i32) => { setFactor(n); }}
          >
            <RootCtx.Provider factor={factor}>
              <List of={boxes}>{(b) => <BranchBox show={show} onRead={props.onRead} />}</List>
            </RootCtx.Provider>
          </host>
        );
      }
      `,
      "IfListAnc.tsx",
    );

    const mod = loadCompiled(code);
    const reads: number[] = [];
    const host = mod.App({ onRead: (n: number) => reads.push(n) });
    runtime.flush();
    expect(reads).toEqual([]);

    // Turn <If> on -> branch re-enter hydrates Leaf with __ancId_0
    host.props.onToggle();
    runtime.flush();
    expect(reads).toEqual([6, 8]);

    // Update root factor -> 10
    reads.length = 0;
    host.props.onSetFactor(10);
    runtime.flush();
    expect(reads).toEqual([30, 40]);

    // Turn off and back on again
    host.props.onToggle();
    runtime.flush();
    reads.length = 0;
    host.props.onToggle();
    runtime.flush();
    expect(reads).toEqual([30, 40]);

    mod.App_unmount(0);
    runtime.flush();
  });

  it("handles multi-root mounts safely without cross-contamination and recovers single-root fast path on unmount", () => {
    const { code } = compile(
      `
      import { createContext, useContext, useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      const TickCtx = createContext<{ tick: Reactive<i32> }>();

      function Leaf(props: { onRead: (v: number) => void }) {
        const { tick } = useContext(TickCtx);
        const doubled = useMemo<i32>(() => tick * 2);
        useEffect(() => {
          props.onRead(doubled);
        }, [doubled]);
        return <host />;
      }

      function Mid(props: { onRead: (v: number) => void }) {
        const kids = useList<{ k: i32 }>([{ k: 0 }]);
        return <List of={kids}>{(k) => <Leaf onRead={props.onRead} />}</List>;
      }

      export function App(props: { initTick: i32; onRead: (v: number) => void }) {
        const [tick, setTick] = useState<i32>(props.initTick);
        const mids = useList<{ k: i32 }>([{ k: 0 }]);
        return (
          <host onInc={() => { setTick(tick + 1); }}>
            <TickCtx.Provider tick={tick}>
              <List of={mids}>{(m) => <Mid onRead={props.onRead} />}</List>
            </TickCtx.Provider>
          </host>
        );
      }
      `,
      "MultiRoot.tsx",
    );

    const mod = loadCompiled(code);
    const logA: number[] = [];
    const logB: number[] = [];

    const hostA = mod.App({ initTick: 10, onRead: (v: number) => logA.push(v) });
    const hostB = mod.App({ initTick: 100, onRead: (v: number) => logB.push(v) });
    runtime.flush();

    expect(logA.at(-1)).toBe(20);
    expect(logB.at(-1)).toBe(200);
    logA.length = 0;
    logB.length = 0;

    // Increment ONLY root A -> root B must NOT change or read root A's tick!
    hostA.props.onInc();
    runtime.flush();
    expect(logA.every((v) => v === 22)).toBe(true);
    expect(logA.length).toBeGreaterThan(0);
    expect(logB).toEqual([]);

    // Increment ONLY root B
    logA.length = 0;
    hostB.props.onInc();
    runtime.flush();
    expect(logA).toEqual([]);
    expect(logB).toEqual([202]);

    // Unmount root A -> root B swap-removes to row 0, App_Table.count === 1 fast path resumes!
    mod.App_unmount(0);
    runtime.flush();

    logB.length = 0;
    hostB.props.onInc();
    runtime.flush();
    expect(logB).toEqual([204]);

    mod.App_unmount(1);
    runtime.flush();
  });
});
