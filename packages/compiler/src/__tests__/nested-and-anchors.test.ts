import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { loadSource } from "./compiled-module.ts";

interface OrderedHost {
  id: number;
  props: Record<string, unknown>;
  removed: boolean;
}

function createOrderedDomHarness() {
  let seq = 0;
  const dom: OrderedHost[] = [];
  const prev = runtime.setHostAdapter({
    createHost(tag?: string, info?: runtime.HostMountInfo<OrderedHost>): OrderedHost {
      void tag;
      const node: OrderedHost = { id: ++seq, props: {}, removed: false };
      if (info?.before) {
        const idx = dom.indexOf(info.before);
        if (idx !== -1) dom.splice(idx, 0, node);
        else dom.push(node);
      } else {
        dom.push(node);
      }
      return node;
    },
    setHostProp(host: OrderedHost, key: string, value: unknown) {
      host.props[key] = value;
    },
    removeHost(host: OrderedHost) {
      host.removed = true;
      const idx = dom.indexOf(host);
      if (idx !== -1) dom.splice(idx, 1);
    },
  });
  return {
    dom,
    restore() {
      runtime.setHostAdapter(prev);
    },
  };
}

describe("Levia Design 5.1.3 / 5.1.4 / 5.1.5: Nested <List>, Branch-<List>, and DOM Anchors", () => {
  it("Design 5.1.3: Nested <List> executes in BFS System order (App -> Group -> A -> B) and cascades unmount", () => {
    const trace: string[] = [];
    const cleanups: string[] = [];

    const mod = loadSource(`
      import { useState, useEffect, useList, useResource, List, type Reactive, type i32 } from "levia-js";

      type GroupInit = { gid: i32 };
      type ChildInit = { cid: i32 };

      function ItemA(props: { gid: i32; cid: i32; tick: Reactive<i32>; log: (s: string) => void; clean: (s: string) => void }) {
        useEffect(() => {
          if (props.tick > 0) props.log("A" + props.gid + props.cid);
        }, [props.tick]);
        useResource(() => {}, () => props.clean("A" + props.gid + props.cid));
        return <host kind="A" />;
      }

      function ItemB(props: { gid: i32; cid: i32; tick: Reactive<i32>; log: (s: string) => void; clean: (s: string) => void }) {
        useEffect(() => {
          if (props.tick > 0) props.log("B" + props.gid + props.cid);
        }, [props.tick]);
        useResource(() => {}, () => props.clean("B" + props.gid + props.cid));
        return <host kind="B" />;
      }

      function Group(props: {
        gid: i32;
        tick: Reactive<i32>;
        onRemove: (id: number) => void;
        log: (s: string) => void;
        clean: (s: string) => void;
      }) {
        const aList = useList<ChildInit>([{ cid: 1 }, { cid: 2 }]);
        const bList = useList<ChildInit>([{ cid: 1 }, { cid: 2 }]);

        useEffect(() => {
          if (props.tick > 0) props.log("G" + props.gid);
        }, [props.tick]);
        useResource(() => {}, () => props.clean("G" + props.gid));

        return (
          <>
            <host kind="group" gid={props.gid} onDrop={() => props.onRemove(props.id)} />
            <List of={aList}>
              {(item) => <ItemA gid={props.gid} cid={item.cid} tick={props.tick} log={props.log} clean={props.clean} />}
            </List>
            <List of={bList}>
              {(item) => <ItemB gid={props.gid} cid={item.cid} tick={props.tick} log={props.log} clean={props.clean} />}
            </List>
          </>
        );
      }

      export function App(props: { log: (s: string) => void; clean: (s: string) => void }) {
        const [tick, setTick] = useState<i32>(0);
        const groups = useList<GroupInit>([{ gid: 1 }, { gid: 2 }]);

        useEffect(() => {
          if (tick > 0) props.log("App");
        }, [tick]);

        return (
          <>
            <host kind="app" onTick={() => { setTick(tick + 1); }} />
            <List of={groups}>
              {(g) => (
                <Group
                  id={g.id}
                  gid={g.gid}
                  tick={tick}
                  onRemove={groups.remove}
                  log={props.log}
                  clean={props.clean}
                />
              )}
            </List>
          </>
        );
      }
    `);

    const app = mod.App({
      log: (s: string) => trace.push(s),
      clean: (s: string) => cleanups.push(s),
    });

    app.props.onTick();
    runtime.flush();

    // BFS System order: App -> all Groups -> all A -> all B
    expect(trace[0]).toBe("App");
    expect(trace.slice(1, 3).sort()).toEqual(["G1", "G2"]);
    expect(trace.slice(3, 7).sort()).toEqual(["A11", "A12", "A21", "A22"]);
    expect(trace.slice(7, 11).sort()).toEqual(["B11", "B12", "B21", "B22"]);

    // Drop Group 1 -> Group 1 and its A11, A12, B11, B12 cascade unmount & cleanup
    const gArch = mod.App_List0_Table;
    const g1Host = gArch.cols.c0_host0[0];
    g1Host.props.onDrop();
    runtime.flush();

    expect(cleanups.sort()).toEqual(["A11", "A12", "B11", "B12", "G1"]);

    // Next tick only runs App, G2, A21, A22, B21, B22
    trace.length = 0;
    app.props.onTick();
    runtime.flush();
    expect(trace[0]).toBe("App");
    expect(trace[1]).toBe("G2");
    expect(trace.slice(2, 4).sort()).toEqual(["A21", "A22"]);
    expect(trace.slice(4, 6).sort()).toEqual(["B21", "B22"]);
  });

  it("Design 5.1.4: <List> inside <If> unmounts all loop items when branch exits and remounts on re-enter", () => {
    const events: string[] = [];

    const mod = loadSource(`
      import { useState, useList, useResource, If, List, type bool, type i32 } from "levia-js";

      type RowInit = { n: i32 };

      function Row(props: { n: i32; log: (s: string) => void }) {
        useResource(
          () => {
            props.log("mount:" + props.n);
          },
          () => props.log("clean:" + props.n),
        );
        return <host kind="row" n={props.n} />;
      }

      export function App(props: { log: (s: string) => void }) {
        const [show, setShow] = useState<bool>(true);
        const rows = useList<RowInit>([{ n: 1 }, { n: 2 }]);

        return (
          <>
            <host kind="root" onToggle={() => { setShow(!show); }} />
            <If when={show}>
              <List of={rows}>
                {(item) => <Row n={item.n} log={props.log} />}
              </List>
            </If>
          </>
        );
      }
    `);

    const root = mod.App({ log: (s: string) => events.push(s) });
    expect(events).toEqual(["mount:1", "mount:2"]);

    // Hide branch -> all loop items unmount and run cleanup
    events.length = 0;
    root.props.onToggle();
    runtime.flush();
    expect(events.sort()).toEqual(["clean:1", "clean:2"]);

    // Show branch again -> loop items remount
    events.length = 0;
    root.props.onToggle();
    runtime.flush();
    expect(events.sort()).toEqual(["mount:1", "mount:2"]);
  });

  it("Design 5.1.5: Adding items to <List> inserts DOM hosts BEFORE following static sibling host", () => {
    const harness = createOrderedDomHarness();
    try {
      const mod = loadSource(`
        import { useList, List, type i32 } from "levia-js";

        type RowInit = { label: i32 };

        function Row(props: { label: i32 }) {
          return <host kind="row" label={props.label} />;
        }

        export function App() {
          const rows = useList<RowInit>([{ label: 1 }, { label: 2 }]);
          return (
            <>
              <host
                kind="header"
                onAdd={(label: number) => rows.add({ label })}
                onClearAndAdd={(label: number) => {
                  rows.clear();
                  rows.add({ label });
                }}
              />
              <List of={rows}>
                {(item) => <Row label={item.label} />}
              </List>
              <host kind="footer" />
            </>
          );
        }
      `);

      const header = mod.App();
      const snapshotDom = () =>
        harness.dom.map((n) =>
          n.props.kind === "row" ? `row:${n.props.label}` : String(n.props.kind),
        );

      expect(snapshotDom()).toEqual(["header", "row:1", "row:2", "footer"]);

      // Adding row:3 must insert BEFORE footer!
      header.props.onAdd(3);
      runtime.flush();
      expect(snapshotDom()).toEqual(["header", "row:1", "row:2", "row:3", "footer"]);

      // Clear and add row:9 must still stay before footer!
      header.props.onClearAndAdd(9);
      runtime.flush();
      expect(snapshotDom()).toEqual(["header", "row:9", "footer"]);
    } finally {
      harness.restore();
    }
  });

  it("Nested <List> inside a Fragment inherits grandparent host container and sibling anchor", () => {
    const records: Array<{ tag: string; parent: any; before: any; props: Record<string, any> }> = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost(tag, opts) {
        const rec = {
          tag,
          parent: opts?.parent,
          before: opts?.before,
          props: {} as Record<string, any>,
        };
        records.push(rec);
        return rec;
      },
      setHostProp(h: any, k: string, v: any) {
        h.props[k] = v;
      },
      removeHost(h: any) {
        h.removed = true;
      },
      swapHosts() {},
      insertBefore() {},
    });

    try {
      const mod = loadSource(`
        import { useList, List, type i32 } from "levia-js";

        type SparkInit = { idx: i32 };
        type ShipInit = { shipId: i32 };

        function Spark(props: { idx: i32 }) {
          return <div kind="spark" idx={props.idx} />;
        }

        function Ship(props: { shipId: i32 }) {
          const sparks = useList<SparkInit>([{ idx: 1 }, { idx: 2 }]);
          return (
            <>
              <List of={sparks}>
                {(sp) => <Spark idx={sp.idx} />}
              </List>
              <div kind="ship" shipId={props.shipId} />
            </>
          );
        }

        export function App() {
          const ships = useList<ShipInit>([{ shipId: 10 }, { shipId: 20 }]);
          return (
            <div kind="outer">
              <div kind="stage" onAddShip={(shipId: number) => ships.add({ shipId })}>
                <List of={ships}>
                  {(s) => <Ship shipId={s.shipId} />}
                </List>
              </div>
            </div>
          );
        }
      `);

      mod.App();
      runtime.flush();

      const stage = records.find((r) => r.props.kind === "stage");
      const ships = records.filter((r) => r.props.kind === "ship");
      const sparks = records.filter((r) => r.props.kind === "spark");

      expect(stage).toBeDefined();
      expect(ships).toHaveLength(2);
      expect(sparks).toHaveLength(4);

      // Every ship must be mounted inside stage
      for (const ship of ships) {
        expect(ship.parent).toBe(stage);
      }

      // Every spark must ALSO be mounted inside stage (grandparent host), NOT root (undefined)!
      for (const spark of sparks) {
        expect(spark.parent).toBe(stage);
      }

      // Dynamically adding a new ship mounts its sparks inside stage too
      stage!.props.onAddShip(30);
      runtime.flush();

      const sparksAfter = records.filter((r) => r.props.kind === "spark");
      expect(sparksAfter).toHaveLength(6);
      for (const spark of sparksAfter) {
        expect(spark.parent).toBe(stage);
      }
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });
});
