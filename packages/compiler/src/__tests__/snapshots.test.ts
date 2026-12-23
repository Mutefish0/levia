import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile, compileProject } from "../parse.ts";
import { loadCompiled } from "./compiled-module.ts";

describe("Levia Vitest Snapshots: Compiled ESM Output & Cross-Module Whole-Program", () => {
  it("snapshots a single component with 4-phase scheduler, prev/curr/next columns, and useResource", () => {
    const { code } = compile(
      `
      import { useState, useMemo, useEffect, useResource, type i32 } from "levia-js";

      export function Counter(props: { onLog: (v: number) => void }) {
        const [count, setCount] = useState<i32>(0);
        const doubled = useMemo<i32>(() => count * 2);

        useEffect(() => {
          props.onLog(doubled);
        }, [doubled]);

        useResource(
          () => {},
          () => {
            props.onLog(-count);
          },
        );

        return (
          <host
            value={doubled}
            onInc={() => {
              setCount(count + 1);
            }}
          />
        );
      }
      `,
      "Counter.tsx",
    );

    expect(code).toMatchSnapshot();

    const logs: number[] = [];
    const mod = loadCompiled(code);
    const host = mod.Counter({ onLog: (v: number) => logs.push(v) });
    expect(host.props.value).toBe(0);
    expect(logs).toEqual([0]);

    host.props.onInc();
    runtime.flush();
    expect(host.props.value).toBe(2);
    expect(logs).toEqual([0, 2]);

    mod.Counter_unmount(0);
    runtime.flush();
    expect(logs).toEqual([0, 2, -1]);
  });

  it("snapshots cross-module compileProject (App.tsx -> ./Card.tsx + ./Panel.tsx) and executes Card1 -> Panel -> Card2", () => {
    const files: Record<string, string> = {
      "src/Card.tsx": `
        import { useEffect, useResource, type Reactive, type i32 } from "levia-js";

        export function Card(props: {
          tag: i32;
          tick: Reactive<i32>;
          log: (s: string) => void;
        }) {
          useResource(
            () => {
              props.log("init:Card" + props.tag);
            },
            () => props.log("clean:Card" + props.tag),
          );
          useEffect(() => {
            if (props.tick > 0) props.log("upd:Card" + props.tag);
          }, [props.tick]);
          return <host kind="card" tag={props.tag} />;
        }
      `,
      "src/Panel.tsx": `
        import { useEffect, useResource, type Reactive, type i32 } from "levia-js";

        export function Panel(props: { tick: Reactive<i32>; log: (s: string) => void }) {
          useResource(
            () => {
              props.log("init:Panel");
            },
            () => props.log("clean:Panel"),
          );
          useEffect(() => {
            if (props.tick > 0) props.log("upd:Panel");
          }, [props.tick]);
          return <host kind="panel" />;
        }
      `,
      "src/App.tsx": `
        import { useState, useList, List, type i32 } from "levia-js";
        import { Card } from "./Card";
        import { Panel } from "./Panel";

        type Item = { tag: i32 };

        export function App(props: { log: (s: string) => void }) {
          const [tick, setTick] = useState<i32>(0);
          const list1 = useList<Item>([{ tag: 1 }]);
          const list2 = useList<Item>([{ tag: 2 }]);

          return (
            <>
              <host kind="root" onTick={() => { setTick(tick + 1); }} />
              <List of={list1}>
                {(item) => <Card id={item.id} tag={item.tag} tick={tick} log={props.log} />}
              </List>
              <Panel tick={tick} log={props.log} />
              <List of={list2}>
                {(item) => <Card id={item.id} tag={item.tag} tick={tick} log={props.log} />}
              </List>
            </>
          );
        }
      `,
    };

    const { code } = compileProject(files, "src/App.tsx");
    expect(code).toMatchSnapshot();

    const trace: string[] = [];
    const mod = loadCompiled(code);
    const root = mod.App({ log: (s: string) => trace.push(s) });
    root.props.onTick();
    runtime.flush();
    mod.App_unmount(0);
    runtime.flush();

    expect(trace).toMatchSnapshot();
  });
});
