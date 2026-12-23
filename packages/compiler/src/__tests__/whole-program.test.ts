import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { loadSource } from "./compiled-module.ts";

describe("Levia Design 4.5.1 & 5.1 & 5.2: Whole-Program System Pipeline", () => {
  it("Design 4.5.1 (Example 1): Parent atomic prop changes on same round child unmounts -> Cleanup reads (1, 0)", () => {
    const logs: string[] = [];
    const mod = loadSource(`
      import { useState, useMemo, useEffect, useResource, If, type Reactive, type bool, type i32 } from "levia-js";

      function Panel(props: { count: Reactive<i32>; log: (s: string) => void }) {
        const doubled = useMemo<i32>(() => props.count * 2);
        useEffect(() => {
          props.log("effect:" + props.count);
        }, [props.count]);

        useResource(
          () => {},
          () => {
            props.log("cleanup:" + props.count + ":" + doubled);
          },
        );

        return <host value={doubled} />;
      }

      export function App(props: { log: (s: string) => void }) {
        const [visible, setVisible] = useState<bool>(true);
        const [count, setCount] = useState<i32>(0);

        return (
          <>
            <host
              onClick={() => {
                setVisible(false);
                setCount(count + 1);
              }}
            />
            <If when={visible}>
              <Panel count={count} log={props.log} />
            </If>
          </>
        );
      }
    `);

    const host = mod.App({ log: (s: string) => logs.push(s) });
    expect(logs).toEqual(["effect:0"]);

    // Click hides Panel AND increments count 0 -> 1 in the same round
    host.props.onClick();
    runtime.flush();

    // Panel skips memo & effect; cleanup reads committed count=1 and last doubled=0
    expect(logs).toEqual(["effect:0", "cleanup:1:0"]);
  });

  it("Design 4.5.1 (Example 2): Parent Memo prop recomputes before child unmounts -> Cleanup reads (2, 0)", () => {
    const logs: string[] = [];
    const mod = loadSource(`
      import { useState, useMemo, useResource, If, type Reactive, type bool, type i32 } from "levia-js";

      function Panel(props: { value: Reactive<i32>; log: (s: string) => void }) {
        const result = useMemo<i32>(() => props.value * 3);
        useResource(
          () => {},
          () => {
            props.log(props.value + ":" + result);
          },
        );
        return <host value={result} />;
      }

      export function App(props: { log: (s: string) => void }) {
        const [visible, setVisible] = useState<bool>(true);
        const [count, setCount] = useState<i32>(0);
        const doubled = useMemo<i32>(() => count * 2);

        return (
          <>
            <host
              onClick={() => {
                setVisible(false);
                setCount(count + 1);
              }}
            />
            <If when={visible}>
              <Panel value={doubled} log={props.log} />
            </If>
          </>
        );
      }
    `);

    const host = mod.App({ log: (s: string) => logs.push(s) });
    expect(logs).toEqual([]);

    host.props.onClick();
    runtime.flush();

    // Parent recomputed doubled (0 -> 2), Panel skipped result (stayed 0)
    expect(logs).toEqual(["2:0"]);
  });

  it("Design 5.1.1: <List> splits parent System -> init, update, and cleanup all follow Card1 -> Panel -> Card2", () => {
    const initOrder: string[] = [];
    const updateOrder: string[] = [];
    const cleanupOrder: string[] = [];

    const mod = loadSource(`
      import { useState, useEffect, useList, useResource, List, type Reactive, type i32 } from "levia-js";

      type Item = { tag: i32 };

      function Card(props: {
        tag: i32;
        tick: Reactive<i32>;
        onInit: (s: string) => void;
        onUpdate: (s: string) => void;
        onClean: (s: string) => void;
      }) {
        useResource(
          () => {
            props.onInit("Card" + props.tag);
          },
          () => {
            props.onClean("Card" + props.tag);
          },
        );
        useEffect(() => {
          if (props.tick > 0) props.onUpdate("Card" + props.tag);
        }, [props.tick]);
        return <host tag={props.tag} />;
      }

      function Panel(props: {
        tick: Reactive<i32>;
        onInit: (s: string) => void;
        onUpdate: (s: string) => void;
        onClean: (s: string) => void;
      }) {
        useResource(
          () => {
            props.onInit("Panel");
          },
          () => {
            props.onClean("Panel");
          },
        );
        useEffect(() => {
          if (props.tick > 0) props.onUpdate("Panel");
        }, [props.tick]);
        return <host kind="panel" />;
      }

      export function App(props: {
        onInit: (s: string) => void;
        onUpdate: (s: string) => void;
        onClean: (s: string) => void;
      }) {
        const [tick, setTick] = useState<i32>(0);
        const list1 = useList<Item>([{ tag: 1 }]);
        const list2 = useList<Item>([{ tag: 2 }]);

        return (
          <>
            <host onTick={() => { setTick(tick + 1); }} />
            <List of={list1}>
              {(item) => (
                <Card
                  tag={item.tag}
                  tick={tick}
                  onInit={props.onInit}
                  onUpdate={props.onUpdate}
                  onClean={props.onClean}
                />
              )}
            </List>
            <Panel
              tick={tick}
              onInit={props.onInit}
              onUpdate={props.onUpdate}
              onClean={props.onClean}
            />
            <List of={list2}>
              {(item) => (
                <Card
                  tag={item.tag}
                  tick={tick}
                  onInit={props.onInit}
                  onUpdate={props.onUpdate}
                  onClean={props.onClean}
                />
              )}
            </List>
          </>
        );
      }
    `);

    const host = mod.App({
      onInit: (s: string) => initOrder.push(s),
      onUpdate: (s: string) => updateOrder.push(s),
      onClean: (s: string) => cleanupOrder.push(s),
    });

    expect(initOrder).toEqual(["Card1", "Panel", "Card2"]);

    host.props.onTick();
    runtime.flush();
    expect(updateOrder).toEqual(["Card1", "Panel", "Card2"]);

    mod.App_unmount(0);
    runtime.flush();
    expect(cleanupOrder).toEqual(["Card1", "Panel", "Card2"]);
  });

  it("Design 5.1.4: <If> inside <List> is strictly inlined per iteration (A1 -> B1 -> A2 -> B2)", () => {
    const order: string[] = [];
    const mod = loadSource(`
      import { useState, useEffect, useList, List, If, type Reactive, type bool, type i32 } from "levia-js";

      type Item = { n: i32 };

      function A(props: { n: i32; tick: Reactive<i32>; log: (s: string) => void }) {
        useEffect(() => {
          if (props.tick > 0) props.log("A" + props.n);
        }, [props.tick]);
        return <host />;
      }

      function B(props: { n: i32; tick: Reactive<i32>; log: (s: string) => void }) {
        useEffect(() => {
          if (props.tick > 0) props.log("B" + props.n);
        }, [props.tick]);
        return <host />;
      }

      export function App(props: { log: (s: string) => void }) {
        const [tick, setTick] = useState<i32>(0);
        const [show, setShow] = useState<bool>(true);
        const items = useList<Item>([{ n: 1 }, { n: 2 }]);

        return (
          <>
            <host
              onTick={() => { setTick(tick + 1); }}
              onHide={() => { setShow(false); }}
            />
            <List of={items}>
              {(item) => (
                <>
                  <A n={item.n} tick={tick} log={props.log} />
                  <If when={show}>
                    <B n={item.n} tick={tick} log={props.log} />
                  </If>
                </>
              )}
            </List>
          </>
        );
      }
    `);

    const host = mod.App({ log: (s: string) => order.push(s) });
    host.props.onTick();
    runtime.flush();

    // V2 Columnar Steady-State Operator: Hook-groups outer, row loop inner -> A1 -> A2 -> B1 -> B2
    // (<If> remains strictly inlined in the same <List> table without spawning a child table)
    expect(order).toEqual(["A1", "A2", "B1", "B2"]);

    order.length = 0;
    host.props.onHide();
    host.props.onTick();
    runtime.flush();
    expect(order).toEqual(["A1", "A2"]);
  });

  it("Design 5.1 & 5.2: rejects recursive components and inline expressions passed to atomic props", () => {
    expect(() =>
      compile(
        `
        export function LoopSelf() {
          return <LoopSelf />;
        }
        `,
        "Recursive.tsx",
      ),
    ).toThrow(/Recursive component/);

    expect(() =>
      compile(
        `
        import { useState, type Reactive, type i32 } from "levia-js";
        function Card(props: { x: Reactive<i32> }) {
          return <host x={props.x} />;
        }
        export function App() {
          const [a, setA] = useState<i32>(1);
          return <Card x={a + 1} />;
        }
        `,
        "InlineReactiveProp.tsx",
      ),
    ).toThrow(/Reactive prop "x"/);
  });
});
