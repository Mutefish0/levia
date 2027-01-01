import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { createDevPartitionHeuristic } from "../partition.ts";
import { loadCompiled } from "./compiled-module.ts";

describe("Levia Dev HMR: State Preservation, Init-Signature Reset & DOM Host Reuse", () => {
  it("preserves scalar, record, and list states across dev HMR hot reload even when siblings are inserted, and resets only states whose init changed", () => {
    const v1Src = `
      import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      function Badge(props: { onReport: (v: number) => void }) {
        const [local, setLocal] = useState<i32>(0);
        const out = useMemo<i32>(() => local * 2);
        useEffect(() => { props.onReport(out); }, [out]);
        return <host kind="badge" out={out} onBump={() => setLocal((n) => n + 1)} />;
      }

      export function App(props: { onReport: (v: number) => void }) {
        const [count, setCount] = useState<i32>(0);
        const [pos, setPos] = useState<{ x: i32; y: i32 }>({ x: 1, y: 2 });
        const items = useList<{ v: i32 }>([{ v: 10 }]);
        return (
          <host
            kind="root"
            count={count}
            px={pos.x}
            onInc={() => setCount((c) => c + 1)}
            onMove={() => setPos((p) => ({ ...p, x: p.x + 8 }))}
            onAdd={(v: number) => items.add({ v })}
          >
            <Badge onReport={props.onReport} />
            <List of={items}>
              {(item) => <host kind="item" v={item.v} />}
            </List>
          </host>
        );
      }
    `;

    // v2 inserts an unrelated <Banner /> sibling before <Badge /> AND changes Badge's formula (local * 10)!
    const v2Src = `
      import { useState, useMemo, useEffect, useList, List, type Reactive, type i32 } from "levia-js";

      function Banner() {
        const [open, setOpen] = useState<boolean>(true);
        return <host kind="banner" open={open} onToggle={() => setOpen(!open)} />;
      }

      function Badge(props: { onReport: (v: number) => void }) {
        const [local, setLocal] = useState<i32>(0);
        const out = useMemo<i32>(() => local * 10);
        useEffect(() => { props.onReport(out); }, [out]);
        return <host kind="badge" out={out} onBump={() => setLocal((n) => n + 1)} />;
      }

      export function App(props: { onReport: (v: number) => void }) {
        const [count, setCount] = useState<i32>(0);
        const [pos, setPos] = useState<{ x: i32; y: i32 }>({ x: 1, y: 2 });
        const items = useList<{ v: i32 }>([{ v: 10 }]);
        return (
          <host
            kind="root"
            count={count}
            px={pos.x}
            onInc={() => setCount((c) => c + 1)}
            onMove={() => setPos((p) => ({ ...p, x: p.x + 8 }))}
            onAdd={(v: number) => items.add({ v })}
          >
            <Banner />
            <Badge onReport={props.onReport} />
            <List of={items}>
              {(item) => <host kind="item" v={item.v} />}
            </List>
          </host>
        );
      }
    `;

    const v1Compiled = compile(v1Src, "HmrApp.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });
    const v2Compiled = compile(v2Src, "HmrApp.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });
    const prodCompiled = compile(v1Src, "HmrApp.tsx", { hmr: false });

    expect(v1Compiled.code).toContain("__levia_hmr_snapshot");
    expect(v1Compiled.code).toContain("import.meta.hot");
    expect(prodCompiled.code).not.toContain("__levia_hmr_snapshot");
    expect(prodCompiled.code).not.toContain("import.meta.hot");

    const v1 = loadCompiled(v1Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));
    const v2 = loadCompiled(v2Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));

    let lastBadgeOut = -1;
    let activeHost: any = null;
    const props = { onReport: (v: number) => { lastBadgeOut = v; } };

    const remount = (nextCode: () => unknown, beforeMount?: () => void) => {
      beforeMount?.();
      activeHost = runtime.runWithMountScope(nextCode, remount).result;
      runtime.flush();
    };

    // Initial mount of v1
    activeHost = runtime.runWithMountScope(() => v1.App(props), remount).result;
    runtime.flush();
    expect(activeHost.props.count).toBe(0);
    expect(lastBadgeOut).toBe(0);

    // Mutate state in v1: count -> 5, pos.x -> 9, items -> [10, 99], Badge.local -> 3
    for (let i = 0; i < 5; i++) activeHost.props.onInc();
    activeHost.props.onMove();
    activeHost.props.onAdd(99);
    const badgeVarV1 = v1Compiled.tableManifest!.find(
      (t) => t.stableTableKey === "App/Badge#0",
    )!.tableVar;
    const badgeTableV1 = v1[badgeVarV1];
    for (let i = 0; i < 3; i++) badgeTableV1.cols.c0_host0[0].props.onBump();
    runtime.flush();

    expect(activeHost.props.count).toBe(5);
    expect(activeHost.props.px).toBe(9);
    expect(lastBadgeOut).toBe(6); // 3 * 2 in v1

    // Trigger HMR reload v1 -> v2
    const snap = v1.__levia_hmr_snapshot();
    v2.__levia_hmr_apply(snap, [
      { props, remount, beforeMount: () => v1.App_dispose() },
    ]);

    // All state preserved AND v2's new Badge formula (3 * 10 = 30) ran immediately!
    expect(activeHost.props.count).toBe(5);
    expect(activeHost.props.px).toBe(9);
    expect(lastBadgeOut).toBe(30);
    expect(Array.from(v2.App_Table.cols.__list_items[0]).map((x: any) => x.v)).toEqual([10, 99]);

    // v3 changes ONLY count's initial value (0 -> 100): count resets to 100, while pos.x, items, and Badge.local stay preserved!
    const v3Src = v2Src.replace(
      "const [count, setCount] = useState<i32>(0);",
      "const [count, setCount] = useState<i32>(100);",
    );
    const v3Compiled = compile(v3Src, "HmrApp.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });
    const v3 = loadCompiled(v3Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));
    const snap2 = v2.__levia_hmr_snapshot();
    v3.__levia_hmr_apply(snap2, [
      { props, remount, beforeMount: () => v2.App_dispose() },
    ]);

    expect(activeHost.props.count).toBe(100);
    expect(activeHost.props.px).toBe(9);
    expect(lastBadgeOut).toBe(30);
    expect(Array.from(v3.App_Table.cols.__list_items[0]).map((x: any) => x.v)).toEqual([10, 99]);

    v3.App_unmount(0);
    runtime.flush();
    v3.App_dispose();
  });

  it("reuses exact host node references, diffs/clears deleted props, and removes orphan hosts during HMR", () => {
    const v1Src = `
      import { useState, type i32 } from "levia-js";

      export function App() {
        const [count, setCount] = useState<i32>(0);
        return (
          <div className="box" title="old-title" data-count={count} onClick={() => setCount((c) => c + 1)}>
            <input placeholder="keep-me" />
            <span className="ephemeral" />
          </div>
        );
      }
    `;

    // v2: changes className ("box" -> "box-v2"), removes `title`, keeps <input>, removes <span>
    const v2Src = `
      import { useState, type i32 } from "levia-js";

      export function App() {
        const [count, setCount] = useState<i32>(0);
        return (
          <div className="box-v2" data-count={count} onClick={() => setCount((c) => c + 1)}>
            <input placeholder="keep-me" />
          </div>
        );
      }
    `;

    const v1Compiled = compile(v1Src, "HostReuse.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });
    const v2Compiled = compile(v2Src, "HostReuse.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });

    const v1 = loadCompiled(v1Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));
    const v2 = loadCompiled(v2Compiled.code.replace(/\bimport\.meta\.hot\b/g, "undefined"));

    let activeRoot: any = null;
    const remount = (nextCode: () => unknown, beforeMount?: () => void) => {
      runtime.setHmrPreservingHosts(true);
      try {
        beforeMount?.();
      } finally {
        runtime.setHmrPreservingHosts(false);
      }
      activeRoot = runtime.runWithMountScope(nextCode, remount).result;
      runtime.flush();
    };

    activeRoot = runtime.runWithMountScope(() => v1.App(), remount).result;
    runtime.flush();

    const v1Div = v1.App_Table.cols.host0[0];
    const v1Input = v1.App_Table.cols.host1[0];
    const v1Span = v1.App_Table.cols.host2[0];

    expect(v1Div.props.className).toBe("box");
    expect(v1Div.props.title).toBe("old-title");
    expect(v1Input.props.placeholder).toBe("keep-me");

    // Mutate count before HMR
    v1Div.props.onClick();
    v1Div.props.onClick();
    runtime.flush();
    expect(v1Div.props["data-count"]).toBe(2);

    // Trigger HMR v1 -> v2
    const snap = v1.__levia_hmr_snapshot();
    v2.__levia_hmr_apply(snap, [
      { props: undefined, remount, beforeMount: () => v1.App_dispose() },
    ]);

    const v2Div = v2.App_Table.cols.host0[0];
    const v2Input = v2.App_Table.cols.host1[0];

    // Exact same host node references reused!
    expect(v2Div).toBe(v1Div);
    expect(v2Input).toBe(v1Input);

    // Changed prop updated, deleted prop cleared, unchanged state preserved!
    expect(v2Div.props.className).toBe("box-v2");
    expect("title" in v2Div.props).toBe(false);
    expect(v2Div.props["data-count"]).toBe(2);
    expect(v2Input.props.placeholder).toBe("keep-me");

    // Removed <span> orphan was cleaned up!
    expect(v1Span.removed).toBe(true);

    // New click handler works on reused node!
    v2Div.props.onClick();
    runtime.flush();
    expect(v2Div.props["data-count"]).toBe(3);

    v2.App_unmount(0);
    runtime.flush();
    v2.App_dispose();
  });

  it("skips unchanged useEffect on HMR remount and re-runs only when deps or body change", () => {
    const v1Src = `
      import { useState, useEffect, type i32 } from "levia-js";

      export function App(props: { log: (s: string) => void }) {
        const [a, setA] = useState<i32>(1);
        const [b, setB] = useState<i32>(10);
        useEffect(() => {
          props.log("effA:" + a);
        }, [a]);
        useEffect(() => {
          props.log("effB:" + b);
        }, [b]);
        return <div className="v1" onIncA={() => setA((x) => x + 1)} />;
      }
    `;

    // v2: only changes className ("v1" -> "v2"); neither effA nor effB changed
    const v2Src = v1Src.replace('className="v1"', 'className="v2"');

    // v3: changes effB's body ONLY ("effB:" -> "effB-v3:"); effA must STILL be skipped!
    const v3Src = v2Src.replace('"effB:"', '"effB-v3:"');

    const compileHmr = (src: string) =>
      loadCompiled(
        compile(src, "EffectHmr.tsx", {
          partitionHeuristic: createDevPartitionHeuristic(),
          hmr: true,
        }).code.replace(/\bimport\.meta\.hot\b/g, "undefined"),
      );

    const v1 = compileHmr(v1Src);
    const v2 = compileHmr(v2Src);
    const v3 = compileHmr(v3Src);

    const logs: string[] = [];
    const props = { log: (s: string) => logs.push(s) };
    let activeMod: any = v1;

    const remount = (nextCode: () => unknown, beforeMount?: () => void) => {
      runtime.setHmrPreservingHosts(true);
      try {
        activeMod.App_unmount(0);
        runtime.flush();
        beforeMount?.();
      } finally {
        runtime.setHmrPreservingHosts(false);
      }
      runtime.runWithMountScope(nextCode, remount);
      runtime.flush();
    };

    runtime.runWithMountScope(() => v1.App(props), remount);
    runtime.flush();
    expect(logs).toEqual(["effA:1", "effB:10"]);

    // v1 -> v2 (cosmetic edit): NEITHER effect should re-run!
    logs.length = 0;
    const snap1 = v1.__levia_hmr_snapshot();
    activeMod = v1;
    v2.__levia_hmr_apply(
      snap1,
      [{ props, remount, beforeMount: () => v1.__levia_hmr_unregister_hooks() }],
      () => v1.App_dispose(),
    );
    expect(logs).toEqual([]);

    // v2 -> v3 (effB body edited): ONLY effB re-runs, effA stays skipped!
    logs.length = 0;
    const snap2 = v2.__levia_hmr_snapshot();
    activeMod = v2;
    v3.__levia_hmr_apply(
      snap2,
      [{ props, remount, beforeMount: () => v2.__levia_hmr_unregister_hooks() }],
      () => v2.App_dispose(),
    );
    expect(logs).toEqual(["effB-v3:10"]);

    v3.App_unmount(0);
    runtime.flush();
    v3.App_dispose();
  });

  it("preserves matching pure useResource across HMR without dispose/create, and disposes unclaimed or edited resources", () => {
    const v1Src = `
      import { useState, useResource, type i32 } from "levia-js";

      export function App(props: { log: (s: string) => void }) {
        const [n, setN] = useState<i32>(0);
        const conn = useResource(
          () => {
            props.log("create:conn");
            return { tag: "ws-v1" };
          },
          (c) => {
            props.log("dispose:" + c.tag);
          },
        );
        return <div className="v1" data-tag={conn.tag} onInc={() => setN((x) => x + 1)} />;
      }
    `;

    // v2: cosmetic edit only -> conn must be REUSED (0 dispose, 0 create!)
    const v2Src = v1Src.replace('className="v1"', 'className="v2"');

    // v3: edits create() body ("ws-v1" -> "ws-v3") -> old conn disposed, new conn created!
    const v3Src = v2Src.replace('"ws-v1"', '"ws-v3"');

    const compileHmr = (src: string) =>
      loadCompiled(
        compile(src, "ResHmr.tsx", {
          partitionHeuristic: createDevPartitionHeuristic(),
          hmr: true,
        }).code.replace(/\bimport\.meta\.hot\b/g, "undefined"),
      );

    const v1 = compileHmr(v1Src);
    const v2 = compileHmr(v2Src);
    const v3 = compileHmr(v3Src);

    const logs: string[] = [];
    const props = { log: (s: string) => logs.push(s) };
    let activeMod: any = v1;

    const remount = (nextCode: () => unknown, beforeMount?: () => void) => {
      runtime.setHmrPreservingHosts(true);
      try {
        activeMod.App_unmount(0);
        runtime.flush();
        beforeMount?.();
      } finally {
        runtime.setHmrPreservingHosts(false);
      }
      runtime.runWithMountScope(nextCode, remount);
      runtime.flush();
    };

    runtime.runWithMountScope(() => v1.App(props), remount);
    runtime.flush();
    expect(logs).toEqual(["create:conn"]);
    const v1Conn = v1.App_Table.cols.__res_0[0];

    // v1 -> v2 (cosmetic edit): resource reused with ZERO dispose & ZERO create!
    logs.length = 0;
    const snap1 = v1.__levia_hmr_snapshot();
    activeMod = v1;
    v2.__levia_hmr_apply(
      snap1,
      [{ props, remount, beforeMount: () => v1.__levia_hmr_unregister_hooks() }],
      () => v1.App_dispose(),
    );
    expect(logs).toEqual([]);
    expect(v2.App_Table.cols.__res_0[0]).toBe(v1Conn);

    // v2 -> v3 (create body changed): new resource created, old unclaimed resource disposed!
    logs.length = 0;
    const snap2 = v2.__levia_hmr_snapshot();
    activeMod = v2;
    v3.__levia_hmr_apply(
      snap2,
      [{ props, remount, beforeMount: () => v2.__levia_hmr_unregister_hooks() }],
      () => v2.App_dispose(),
    );
    expect(logs).toEqual(["create:conn", "dispose:ws-v1"]);
    expect(v3.App_Table.cols.__res_0[0]).not.toBe(v1Conn);
    expect(v3.App_Table.cols.__res_0[0].tag).toBe("ws-v3");

    // Final real unmount disposes v3's resource normally
    logs.length = 0;
    v3.App_unmount(0);
    runtime.flush();
    v3.App_dispose();
    expect(logs).toEqual(["dispose:ws-v3"]);
  });

  it("does not invalidate/reload when HMR receives undefined (syntax error), preserving state for recovery", () => {
    const src = `
      import { useState, type i32 } from "levia-js";
      export function App() {
        const [n, setN] = useState<i32>(1);
        return <div data-n={n} onInc={() => setN((x) => x + 1)} />;
      }
    `;
    const { code } = compile(src, "RecoverHmr.tsx", {
      partitionHeuristic: createDevPartitionHeuristic(),
      hmr: true,
    });

    let acceptCb: ((next: any) => void) | undefined;
    let invalidated = false;
    const fakeHot = {
      accept(cb: (next: any) => void) {
        acceptCb = cb;
      },
      invalidate() {
        invalidated = true;
      },
    };
    const names = Array.from(
      code.matchAll(/export (?:const|function) (\w+)/g),
      (m) => m[1],
    );
    const js = code
      .replace(/^import ([\s\S]*?) from ["']levia-js["'];/m, "const $1 = rt;")
      .replace(/\bimport\.meta\.hot\b/g, "__hot")
      .replace(/export /g, "");
    const v1 = new Function("rt", "__hot", js + "\nreturn {" + names.join(",") + "}")(
      runtime,
      fakeHot,
    );

    const root = v1.App();
    root.props.onInc();
    root.props.onInc();
    runtime.flush();
    expect(v1.App_Table.cols.n[0]).toBe(3);

    // Simulate syntax error: Vite invokes accept callback with undefined
    expect(acceptCb).toBeDefined();
    acceptCb!(undefined);
    expect(invalidated).toBe(false);
    // Live state is completely preserved!
    expect(v1.App_Table.cols.n[0]).toBe(3);

    v1.App_unmount(0);
    runtime.flush();
    v1.App_dispose();
  });
});
