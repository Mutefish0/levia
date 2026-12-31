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
});
